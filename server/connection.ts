import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderModel,
  ProviderInput,
  ProviderPersistence,
  ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import {
  ActionType,
  PendingMessageKind,
  ReconnectResultType,
  TurnState,
  type UsageInfo,
  chatReducer,
  type ActiveTurn,
  type ChatAction,
  type ChatState,
  type Turn,
} from "@microsoft/agent-host-protocol";
import {
  AhpClient,
  type Subscription,
} from "@microsoft/agent-host-protocol/client";
import { readSession } from "./title.ts";
import { createSessionConfig } from "./session-placement.ts";
import { clientIds, dial, redial } from "./transport.ts";
import {
  type ClientTools,
  connectClientTools,
  ownedRunningCall,
  publish,
} from "./client-tools.ts";
import { readModels } from "./models.ts";
import { makeMessage } from "./prompt.ts";
import { pendingPermissions } from "./permissions.ts";
import {
  commandsOf,
  readCustomizations,
  readSlashCompletions,
  usageOf,
  withCompletedCommands,
} from "./session-info.ts";
import { timeline } from "./timeline.ts";
// Wire shape introduced by the optional Paseo rename capability.
type Rename = {
  type: "session.rename";
  requestId: string;
  persistence: ProviderPersistence;
  title: string;
};
type Open = Extract<ProviderInput, { type: "session.open" }>;
type Emit = (event: ProviderEvent) => void;
type Live = {
  client: AhpClient;
  /** The AHP session channel. */
  session: string;
  channel: string;
  /** The last chat action applied, to resume from after a reconnect. */
  seq: number;
  state: ChatState;
  pending?: string;
  /** Paseo's message id for each turn a Paseo prompt or steer started, so Paseo matches the host's copy. */
  prompts: Map<string, string>;
  model?: string;
  models: ProviderModel[];
  /** The AHP provider whose models this session can use, to read them again. */
  provider?: string;
  thinking?: string;
  steers: Map<string, { clientMessageId: string; turnId: string }>;
  /** Steers the host accepted, by pending message id, until pi starts their turn. */
  steered: Map<string, string>;
  /**
   * Prompts queued behind a running turn, by pending message id, to Paseo's message id.
   * Each is answered when the host starts its turn, or fails if the host drops it.
   */
  queued: Map<string, string>;
  commands?: string;
  permissions: ReturnType<typeof pendingPermissions>;
  /** The session's MCP tools, when the host accepted them as client tools. */
  tools?: ClientTools;
  /** Client tool calls this plugin has started running. */
  running: Set<string>;
};
const features = [
  "session.persistence",
  "session.list",
  "session.rename",
  "session.configure",
  "prompt.message",
  "prompt.image",
  "permission",
  "prompt.steer",
  "prompt.command",
];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function connection(
  url: URL,
  offered: readonly string[],
): Omit<ProviderConnection, "send"> & {
  send(input: ProviderInput | Rename): Promise<void>;
  /** Closes one session's socket without telling the host, as a network drop would. For tests. */
  dropForTest?(sessionId: string): void;
} {
  // Exclude credentials (including the query token) from persisted Paseo handles.
  const host = url.origin + url.pathname;
  // Paseo serializes this object to derive the session ID. Match existing opened handles.
  const persistenceFor = (resource: string) => ({
    version: 1,
    data: { resource, host },
  });
  const capabilities = features.filter((c) => offered.includes(c));
  const listeners = new Set<Emit>();
  const sessions = new Map<string, Live>();
  const clients = new Set<AhpClient>();
  let closed = false;
  const emit: Emit = (e) => {
    for (const f of listeners) f(e);
  };
  function publishModels(id: string, live: Live) {
    emit({
      type: "session.config",
      sessionId: id,
      config: {
        model: live.model,
        models: live.models,
        modes: [],
        thinkingOption: live.thinking,
        thinkingOptions:
          live.models.find((m) => m.id === live.model)?.thinkingOptions ?? [],
      },
    });
  }
  /** Ends a queued prompt Paseo is still waiting on, as failed. */
  function failQueued(id: string, live: Live, pendingId: string, message: string) {
    const clientMessageId = live.queued.get(pendingId);
    if (!clientMessageId) return;
    live.queued.delete(pendingId);
    emit({
      type: "session.prompt_result",
      sessionId: id,
      clientMessageId,
      result: { type: "failed", error: { message } },
    });
  }
  function syncPermissions(id: string, live: Live) {
    if (!capabilities.includes("permission")) return;
    const next = pendingPermissions(live.state.activeTurn);
    for (const [key, v] of next)
      if (
        JSON.stringify(live.permissions.get(key)?.request) !==
        JSON.stringify(v.request)
      )
        emit({ type: "session.permission", sessionId: id, request: v.request });
    for (const key of live.permissions.keys())
      if (!next.has(key))
        emit({
          type: "session.permission_resolved",
          sessionId: id,
          permissionId: key,
        });
    live.permissions = next;
  }
  async function publishCommands(id: string, live: Live) {
    let commands;
    try {
      commands = withCompletedCommands(
        commandsOf(await readCustomizations(live.client, live.session)),
        await readSlashCompletions(live.client, live.channel),
      );
    } catch (e) {
      if (sessions.get(id) === live)
        emit({
          type: "session.notice",
          sessionId: id,
          notice: {
            id: "session-commands",
            severity: "warning",
            title: "Cannot read the session's skills and prompts",
            description: message(e),
          },
        });
      return;
    }
    if (sessions.get(id) !== live) return;
    const key = JSON.stringify(commands);
    if (live.commands === key) return;
    live.commands = key;
    emit({ type: "session.commands", sessionId: id, commands });
  }
  function publishUsage(id: string, live: Live, turnId: string, u: UsageInfo) {
    emit({
      type: "session.usage",
      sessionId: id,
      turnId,
      usage: usageOf(u, live.models.find((m) => m.id === live.model)),
    });
  }
  async function acquire() {
    const c = await dial(url);
    if (closed) {
      await c.shutdown();
      throw new Error("Provider closed");
    }
    clients.add(c);
    return c;
  }
  async function release(c: AhpClient) {
    clients.delete(c);
    await c.shutdown();
  }
  async function list(input: Extract<ProviderInput, { type: "sessions" }>) {
    const c = await acquire();
    try {
      const rows: ProviderSessionSummary[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await c.request("listSessions", {
          channel: "ahp-root://",
          limit: 100,
          cursor,
        });
        for (const s of page.items) {
          const dir = s.workingDirectories?.find((d) => d.startsWith("file:"));
          if (!dir) continue;
          const cwd = fileURLToPath(dir);
          if (input.cwd && input.cwd !== cwd) continue;
          if (
            input.query &&
            !s.title.toLowerCase().includes(input.query.toLowerCase())
          )
            continue;
          rows.push({
            cwd,
            title: s.title,
            updatedAt: s.modifiedAt,
            persistence: persistenceFor(s.resource),
          });
          if (input.limit && rows.length >= input.limit) break;
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor))
          throw new Error("Host repeated a session list cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor && (!input.limit || rows.length < input.limit));
      emit({ type: "sessions", requestId: input.requestId, sessions: rows });
    } finally {
      await release(c);
    }
  }
  async function watch(id: string, live: Live, sub: Subscription, seq: number) {
    const rendered = new Map<string, string>();
    function show(t: Turn | ActiveTurn) {
      for (const item of timeline(
        t,
        live.prompts.get(t.id),
      )) {
        const key = JSON.stringify(item);
        if (rendered.get(item.id) === key) continue;
        rendered.set(item.id, key);
        emit({ type: "timeline.item", sessionId: id, item });
      }
    }
    try {
      while (true) {
        for await (const event of sub) {
          if (event.type !== "action" || sessions.get(id) !== live) continue;
          const env = event.params;
          if (env.serverSeq <= seq) continue;
          seq = env.serverSeq;
          live.seq = seq;
          const a = env.action as ChatAction;
          if (a.type === ActionType.ChatPendingMessageSet) {
            const steer = live.steers.get(a.id);
            if (steer) {
              live.steers.delete(a.id);
              emit({
                type: "session.prompt_result",
                sessionId: id,
                clientMessageId: steer.clientMessageId,
                result: env.rejectionReason
                  ? { type: "failed", error: { message: env.rejectionReason } }
                  : { type: "steer", turnId: steer.turnId },
              });
              if (!env.rejectionReason)
                live.steered.set(a.id, steer.clientMessageId);
            }
          }
          if (a.type === ActionType.ChatPendingMessageSet && env.rejectionReason)
            failQueued(id, live, a.id, env.rejectionReason);
          if (a.type === ActionType.ChatPendingMessageRemoved) {
            live.steered.delete(a.id);
            failQueued(id, live, a.id, "The host dropped the queued message");
          }
          if (env.rejectionReason) {
            if (
              a.type === ActionType.ChatInputCompleted ||
              a.type === ActionType.ChatToolCallConfirmed ||
              a.type === ActionType.ChatToolCallResultConfirmed
            ) {
              emit({
                type: "session.notice",
                sessionId: id,
                notice: {
                  id:
                    "approval-" +
                    ("toolCallId" in a ? a.toolCallId : a.requestId),
                  severity: "error",
                  title: "Host rejected the tool response",
                  description: env.rejectionReason,
                },
              });
              live.permissions.clear();
              syncPermissions(id, live);
            }
            if (
              a.type === ActionType.ChatTurnStarted &&
              live.pending === a.turnId
            ) {
              live.pending = undefined;
              emit({
                type: "session.turn",
                sessionId: id,
                turnId: a.turnId,
                state: "failed",
                error: { message: env.rejectionReason },
              });
            }
            continue;
          }
          live.state = chatReducer(live.state, a);
          if (a.type === ActionType.ChatToolCallReady) runClientTools(live);
          if (a.type === ActionType.ChatTurnStarted) {
            // pi started this turn from a steer of ours: tag it with Paseo's id, or Paseo shows it twice.
            const steered = a.queuedMessageId
              ? live.steered.get(a.queuedMessageId)
              : undefined;
            if (steered && a.queuedMessageId) {
              live.steered.delete(a.queuedMessageId);
              live.prompts.set(a.turnId, steered);
            }
            // The host started a prompt we queued behind the turn before it: that is its answer.
            const queued = a.queuedMessageId
              ? live.queued.get(a.queuedMessageId)
              : undefined;
            if (queued && a.queuedMessageId) {
              live.queued.delete(a.queuedMessageId);
              live.prompts.set(a.turnId, queued);
              emit({
                type: "session.prompt_result",
                sessionId: id,
                clientMessageId: queued,
                result: { type: "turn", turnId: a.turnId },
              });
            }
            if (live.pending !== a.turnId)
              emit({
                type: "session.turn",
                sessionId: id,
                turnId: a.turnId,
                state: "started",
              });
            live.pending = undefined;
          }
          if (
            a.type === ActionType.ChatInputRequested ||
            a.type === ActionType.ChatInputCompleted ||
            a.type === ActionType.ChatToolCallReady ||
            a.type === ActionType.ChatToolCallComplete ||
            a.type === ActionType.ChatToolCallConfirmed ||
            a.type === ActionType.ChatToolCallResultConfirmed ||
            !live.state.activeTurn
          )
            syncPermissions(id, live);
          if (
            a.type === ActionType.ChatResponsePart &&
            a.part.kind === "systemNotification"
          )
            await publishCommands(id, live);
          if (a.type === ActionType.ChatUsage)
            publishUsage(id, live, a.turnId, a.usage);
          if (live.state.activeTurn) show(live.state.activeTurn);
          if (
            a.type === ActionType.ChatTurnComplete ||
            a.type === ActionType.ChatTurnCancelled ||
            a.type === ActionType.ChatError
          ) {
            const turn = live.state.turns.findLast((t) => t.id === a.turnId);
            if (turn) show(turn);
            emit({
              type: "session.turn",
              sessionId: id,
              turnId: a.turnId,
              state:
                a.type === ActionType.ChatError
                  ? "failed"
                  : a.type === ActionType.ChatTurnCancelled
                  ? "canceled"
                  : "completed",
              ...(a.type === ActionType.ChatError
                ? { error: { message: a.part.error.message } }
                : {}),
            });
            live.prompts.delete(a.turnId);
            rendered.clear();
            // Extension commands exist once pi has started, which a first turn guarantees.
            await publishCommands(id, live);
          }
        }
        // The connection dropped. Rejoin as the same client while the host keeps our place.
        if (closed || sessions.get(id) !== live) break;
        const before = live.state.activeTurn?.id;
        const resumed = await resume(live);
        if (!resumed) break;
        sub = resumed.sub;
        seq = resumed.seq;
        // Resuming rebuilds the state without going through the loop above. A turn that
        // ended meanwhile, or that a host restart dropped, must still end in Paseo, or
        // Paseo keeps waiting for it and holds queued messages.
        if (before && live.state.activeTurn?.id !== before) {
          const turn = live.state.turns.findLast((t) => t.id === before);
          if (turn) show(turn);
          emit({
            type: "session.turn",
            sessionId: id,
            turnId: before,
            state:
              turn?.state === TurnState.Complete
                ? "completed"
                : turn?.state === TurnState.Error
                  ? "failed"
                  : "canceled",
            ...(turn?.state === TurnState.Error
              ? {
                  error: {
                    message:
                      turn.responseParts.findLast((p) => p.kind === "error")?.error.message ??
                      "The turn failed",
                  },
                }
              : {}),
          });
          live.prompts.delete(before);
          rendered.clear();
        }
        if (live.state.activeTurn && live.state.activeTurn.id !== before) {
          emit({ type: "session.turn", sessionId: id, turnId: live.state.activeTurn.id, state: "started" });
          show(live.state.activeTurn);
        }
      }
    } finally {
      if (sessions.get(id) === live) {
        for (const pendingId of live.queued.keys())
          failQueued(id, live, pendingId, "Disconnected before the queued message started");
        for (const steer of live.steers.values())
          emit({
            type: "session.prompt_result",
            sessionId: id,
            clientMessageId: steer.clientMessageId,
            result: {
              type: "failed",
              error: {
                message: "Disconnected before steering was acknowledged",
              },
            },
          });
        sessions.delete(id);
        await live.tools?.close();
        await release(live.client);
        emit({
          type: "session.runtime_failed",
          sessionId: id,
          error: {
            message: "AHP session disconnected. Resume to reload host history.",
          },
        });
      }
    }
  }
  /**
   * Offers the session's MCP tools, such as Paseo's own, to the host as client
   * tools. A host without client tools rejects them and the session goes on.
   */
  async function offerTools(
    id: string,
    c: AhpClient,
    session: string,
    servers: Open["config"]["mcpServers"],
  ): Promise<ClientTools | undefined> {
    const clientId = clientIds.get(c);
    if (!clientId || !Object.keys(servers).length) return undefined;
    const tools = await connectClientTools(servers, (description) =>
      emit({
        type: "session.notice",
        sessionId: id,
        notice: {
          id: "client-tools",
          severity: "warning",
          title: "Cannot offer a tool server to the AHP host",
          description,
        },
      }),
    );
    if (!tools.tools.length) {
      await tools.close();
      return undefined;
    }
    if (await publish(c, session, clientId, tools.tools)) return tools;
    await tools.close();
    return undefined;
  }
  /** Runs each client tool call the host routed to this client, once. */
  function runClientTools(live: Live) {
    const tools = live.tools;
    const clientId = clientIds.get(live.client);
    const turn = live.state.activeTurn;
    if (!tools || !clientId || !turn) return;
    for (const part of turn.responseParts) {
      if (part.kind !== "toolCall") continue;
      const call = ownedRunningCall(part.toolCall, clientId);
      if (!call || live.running.has(call.toolCallId)) continue;
      const running = tools.run(call.toolName, call.input);
      if (!running) continue;
      live.running.add(call.toolCallId);
      void running.then((result) => {
        live.running.delete(call.toolCallId);
        if (live.state.activeTurn?.id !== turn.id) return;
        live.client.dispatch(live.channel, {
          type: ActionType.ChatToolCallComplete,
          turnId: turn.id,
          toolCallId: call.toolCallId,
          result,
        });
      });
    }
  }
  /**
   * Reconnects a session whose AHP connection dropped, as the same client, and
   * offers its tools again. Retries for a while, inside the host's grace period
   * for a disconnected client. Returns the chat subscription to keep reading.
   */
  async function resume(
    live: Live,
  ): Promise<{ sub: Subscription; seq: number } | undefined> {
    const clientId = clientIds.get(live.client);
    if (!clientId) return undefined;
    clients.delete(live.client);
    for (const delay of [250, 1000, 2000, 4000, 8000]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (closed) return undefined;
      let sub: Subscription | undefined;
      try {
        const { client, result } = await redial(
          url,
          clientId,
          live.seq,
          [live.session, live.channel],
          (c) => {
            sub = c.attachSubscription(live.channel);
          },
        );
        if (closed) {
          await client.shutdown();
          return undefined;
        }
        if ("missing" in result && result.missing?.includes(live.channel)) {
          await client.shutdown();
          return undefined;
        }
        clients.add(client);
        live.client = client;
        let seq = live.seq;
        if (result.type === ReconnectResultType.Replay) {
          for (const envelope of result.actions) {
            if (envelope.channel !== live.channel || envelope.serverSeq <= seq) continue;
            seq = envelope.serverSeq;
            if (!envelope.rejectionReason)
              live.state = chatReducer(live.state, envelope.action as ChatAction);
          }
        } else {
          const snapshot = result.snapshots.find((s) => s.resource === live.channel);
          if (snapshot) {
            live.state = snapshot.state as ChatState;
            seq = snapshot.fromSeq;
          }
        }
        // A restarted host forgets its active clients; offering the tools again is harmless otherwise.
        if (live.tools)
          await publish(client, live.session, clientId, live.tools.tools);
        runClientTools(live);
        return sub ? { sub, seq } : undefined;
      } catch {
        await sub?.close();
      }
    }
    return undefined;
  }
  function resourceFor(handle: ProviderPersistence) {
    const d = handle.data;
    if (
      handle.version !== 1 ||
      !d ||
      typeof d !== "object" ||
      Array.isArray(d) ||
      d.host !== host ||
      typeof d.resource !== "string"
    ) {
      throw new Error("Invalid session handle for this AHP host");
    }
    return d.resource;
  }
  async function open(input: Open) {
    if (sessions.has(input.sessionId))
      throw new Error("Paseo session is already connected");
    const uri = input.persistence
      ? resourceFor(input.persistence)
      : "ahp-session:/" + randomUUID();
    const c = await acquire();
    try {
      if (!input.persistence) {
        const config = createSessionConfig(input.config);
        await c.request("createSession", {
          channel: uri,
          workingDirectories: [pathToFileURL(input.config.cwd).href],
          ...(config ? { config } : {}),
        });
      }
      const title = input.persistence ? undefined : input.config.title?.trim();
      let titleError: string | undefined;
      const state = await readSession(c, uri, title, (error) => {
        titleError = message(error);
      });
      const channel = state?.defaultChat ?? state?.chats?.[0]?.resource;
      if (!channel) throw new Error("The AHP session did not advertise a chat");
      const { result, subscription } = await c.subscribe(channel);
      let chat = result.snapshot?.state as ChatState | undefined;
      if (!chat || !Array.isArray(chat.turns))
        throw new Error("Host returned no chat snapshot");
      let seq = result.snapshot!.fromSeq;
      const cursors = new Set<string>();
      while (input.history === "replay" && chat.turnsNextCursor) {
        const cursor = chat.turnsNextCursor;
        if (cursors.has(cursor))
          throw new Error("Host repeated a history cursor");
        cursors.add(cursor);
        await c.request("fetchTurns", { channel, cursor });
        while (chat.turnsNextCursor === cursor) {
          const { value, done } = await subscription.next();
          if (done) throw new Error("Host disconnected while loading history");
          if (value.type !== "action" || value.params.serverSeq <= seq)
            continue;
          seq = value.params.serverSeq;
          if (!value.params.rejectionReason)
            chat = chatReducer(chat, value.params.action as ChatAction);
        }
      }
      const id = input.sessionId;
      const live: Live = {
        client: c,
        session: uri,
        channel,
        seq,
        state: chat,
        model: input.config.model ?? chat.draft?.model?.id,
        thinking:
          input.config.thinkingOption ??
          (typeof chat.draft?.model?.config?.thinkingLevel === "string"
            ? chat.draft.model.config.thinkingLevel
            : undefined),
        steers: new Map(),
        steered: new Map(),
        queued: new Map(),
        prompts: new Map(),
        permissions: new Map(),
        models: await readModels(c, state?.provider),
        provider: state?.provider,
        running: new Set(),
      };
      live.tools = await offerTools(id, c, uri, input.config.mcpServers);
      sessions.set(id, live);
      emit({
        type: "session.opened",
        sessionId: id,
        requestId: input.requestId,
        cwd: input.config.cwd,
        title: state?.title,
        restoration: "core",
        capabilities,
        persistence: persistenceFor(uri),
      });
      if (titleError !== undefined) {
        emit({
          type: "session.notice",
          sessionId: id,
          notice: {
            id: "initial-title",
            severity: "warning",
            title: "Could not set the AHP session title",
            description: titleError,
          },
        });
      }
      publishModels(id, live);
      syncPermissions(id, live);
      if (input.history === "replay")
        for (const t of chat.turns) {
          if (t.usage) publishUsage(id, live, t.id, t.usage);
          for (const item of timeline(t))
            emit({
              type: "timeline.item",
              sessionId: id,
              item,
              timestamp: t.startedAt,
            });
          emit({
            type: "session.turn",
            sessionId: id,
            turnId: t.id,
            state:
              t.state === "cancelled"
                ? "canceled"
                : t.state === "error"
                ? "failed"
                : "completed",
          });
        }
      if (chat.activeTurn) {
        emit({
          type: "session.turn",
          sessionId: id,
          turnId: chat.activeTurn.id,
          state: "started",
        });
        for (const item of timeline(chat.activeTurn))
          emit({ type: "timeline.item", sessionId: id, item });
      }
      await publishCommands(id, live);
      // Without replay, the context in use comes from the last turn the host kept.
      const last = chat.turns.findLast((t) => t.usage);
      if (input.history !== "replay" && last?.usage)
        publishUsage(id, live, last.id, last.usage);
      emit({
        type: "session.ready",
        sessionId: id,
        requestId: input.requestId,
      });
      void watch(id, live, subscription, seq).catch(() => {});
    } catch (e) {
      await release(c);
      throw e;
    }
  }
  return {
    version: 1,
    capabilities,
    onEvent(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    async send(i: ProviderInput | Rename) {
      try {
        if (i.type === "catalog") {
          const client = await acquire();
          try {
            emit({
              type: "catalog",
              requestId: i.requestId,
              catalog: { models: await readModels(client), modes: [] },
            });
          } finally {
            await release(client);
          }
          return;
        }
        if (i.type === "session.rename") {
          if (!capabilities.includes("session.rename"))
            throw new Error("Session rename was not negotiated");
          const uri = resourceFor(i.persistence);
          const title = i.title.trim();
          if (!title) throw new Error("A session title is required");
          const client = await acquire();
          try {
            await readSession(client, uri, title);
          } finally {
            await release(client);
          }
          emit({ type: "request.completed", requestId: i.requestId });
          return;
        }
        if (i.type === "sessions") return await list(i);
        if (i.type === "session.open") return await open(i);
        if (!("sessionId" in i)) throw new Error("Unsupported request");
        const live = sessions.get(i.sessionId);
        if (!live) throw new Error("Session is not connected");
        if (i.type === "session.permission") {
          const pending = live.permissions.get(i.permissionId);
          if (!pending)
            throw new Error("This confirmation is no longer pending");
          live.client.dispatch(live.channel, pending.answer(i.response));
          return;
        }
        if (i.type === "session.prompt") {
          const p = i.prompt;
          const model = live.model
            ? {
                id: live.model,
                ...(live.thinking
                  ? { config: { thinkingLevel: live.thinking } }
                  : {}),
              }
            : undefined;
          const msg = makeMessage(p, model);
          const active = live.state.activeTurn?.id ?? live.pending;
          if (active && p.delivery === "steer") {
            const id = randomUUID();
            live.client.dispatch(live.channel, {
              type: ActionType.ChatPendingMessageSet,
              kind: PendingMessageKind.Steering,
              id,
              message: msg,
            });
            live.steers.set(id, {
              clientMessageId: p.clientMessageId,
              turnId: active,
            });
            return;
          }
          if (active) {
            // A turn is already running, for example one the daemon lost track of across a
            // restart. Queue the prompt on the host, which starts it when that turn ends.
            const pendingId = randomUUID();
            live.queued.set(pendingId, p.clientMessageId);
            live.client.dispatch(live.channel, {
              type: ActionType.ChatPendingMessageSet,
              kind: PendingMessageKind.Queued,
              id: pendingId,
              message: msg,
            });
            return;
          }
          const turnId = randomUUID();
          live.client.dispatch(live.channel, {
            type: ActionType.ChatTurnStarted,
            turnId,
            startedAt: new Date().toISOString(),
            message: msg,
          });
          live.pending = turnId;
          live.prompts.set(turnId, p.clientMessageId);
          emit({
            type: "session.prompt_result",
            sessionId: i.sessionId,
            clientMessageId: p.clientMessageId,
            result: { type: "turn", turnId },
          });
          emit({
            type: "session.turn",
            sessionId: i.sessionId,
            turnId,
            state: "started",
          });
          return;
        }
        if (i.type === "session.configure") {
          const { model, thinkingOption } = i.changes;
          if (
            Object.keys(i.changes).some(
              (k) => k !== "model" && k !== "thinkingOption",
            )
          )
            throw new Error("Unsupported session configuration");
          const nextId = model === undefined ? live.model : model ?? undefined;
          // The host's models can change after the session opened (pi's models.json is read
          // again when the host restarts), so read them again before refusing one.
          if (model && !live.models.some((m) => m.id === model)) {
            live.models = await readModels(live.client, live.provider);
            publishModels(i.sessionId, live);
          }
          const selected = live.models.find((m) => m.id === nextId);
          if (model && (!selected || selected.isSelectable === false))
            throw new Error("The AHP host does not offer the selected model");
          const supports = (id: string) =>
            selected?.thinkingOptions?.some((o) => o.id === id);
          if (thinkingOption && !supports(thinkingOption))
            throw new Error(
              "The selected model does not offer this thinking level",
            );
          const nextThinking =
            thinkingOption === undefined
              ? live.thinking && supports(live.thinking)
                ? live.thinking
                : selected?.defaultThinkingOptionId
              : thinkingOption ?? undefined;
          live.model = nextId;
          live.thinking = nextThinking;
          publishModels(i.sessionId, live);
        } else if (i.type === "session.close") {
          sessions.delete(i.sessionId);
          await live.tools?.close();
          await release(live.client);
          emit({ type: "session.closed", sessionId: i.sessionId });
        } else if (i.type === "session.interrupt") {
          const turnId = live.state.activeTurn?.id ?? live.pending;
          if (turnId)
            live.client.dispatch(live.channel, {
              type: ActionType.ChatTurnCancelled,
              turnId,
              duration: 0,
            });
        } else throw new Error("Unsupported session operation");
        emit({ type: "request.completed", requestId: i.requestId });
      } catch (e) {
        const error = { message: message(e) };
        if (i.type === "session.prompt")
          emit({
            type: "session.prompt_result",
            sessionId: i.sessionId,
            clientMessageId: i.prompt.clientMessageId,
            result: { type: "failed", error },
          });
        else if ("requestId" in i)
          emit({ type: "request.failed", requestId: i.requestId, error });
        else throw e;
      }
    },
    dropForTest(sessionId: string) {
      const live = sessions.get(sessionId);
      void live?.client.shutdown();
    },
    async close() {
      closed = true;
      await Promise.allSettled([...sessions.values()].map((live) => live.tools?.close()));
      sessions.clear();
      await Promise.all([...clients].map(release));
      listeners.clear();
    },
  };
}
