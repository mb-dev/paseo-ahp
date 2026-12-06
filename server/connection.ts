import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import {
  ActionType,
  MessageKind,
  chatReducer,
  type ActiveTurn,
  type ChatAction,
  type ChatState,
  type SessionState,
  type Turn,
} from "@microsoft/agent-host-protocol";
import {
  AhpClient,
  type Subscription,
} from "@microsoft/agent-host-protocol/client";
import { dial } from "./transport.ts";
import { timeline } from "./timeline.ts";
type Open = Extract<ProviderInput, { type: "session.open" }>;
type Emit = (event: ProviderEvent) => void;
type Live = {
  client: AhpClient;
  channel: string;
  state: ChatState;
  pending?: string;
  localPrompt?: { turnId: string; clientMessageId: string };
  model?: string;
};
const features = ["session.persistence", "session.list", "prompt.message"];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function connection(
  url: URL,
  offered: readonly string[],
): ProviderConnection {
  // Exclude credentials (including the query token) from persisted Paseo handles.
  const host = url.origin + url.pathname;
  const capabilities = features.filter((c) => offered.includes(c));
  const listeners = new Set<Emit>();
  const sessions = new Map<string, Live>();
  const clients = new Set<AhpClient>();
  let closed = false;
  const emit: Emit = (e) => {
    for (const f of listeners) f(e);
  };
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
            persistence: { version: 1, data: { host, resource: s.resource } },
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
        live.localPrompt?.turnId === t.id
          ? live.localPrompt.clientMessageId
          : undefined,
      )) {
        const key = JSON.stringify(item);
        if (rendered.get(item.id) === key) continue;
        rendered.set(item.id, key);
        emit({ type: "timeline.item", sessionId: id, item });
      }
    }
    try {
      for await (const event of sub) {
        if (event.type !== "action" || sessions.get(id) !== live) continue;
        const env = event.params;
        if (env.serverSeq <= seq) continue;
        seq = env.serverSeq;
        const a = env.action as ChatAction;
        if (env.rejectionReason) {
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
        if (a.type === ActionType.ChatTurnStarted) {
          if (live.pending !== a.turnId)
            emit({
              type: "session.turn",
              sessionId: id,
              turnId: a.turnId,
              state: "started",
            });
          live.pending = undefined;
        }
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
          if (live.localPrompt?.turnId === a.turnId)
            live.localPrompt = undefined;
          rendered.clear();
        }
      }
    } finally {
      if (sessions.get(id) === live) {
        sessions.delete(id);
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
  async function open(input: Open) {
    if (sessions.has(input.sessionId))
      throw new Error("Paseo session is already connected");
    let uri: string;
    if (input.persistence) {
      const d = input.persistence.data;
      if (
        input.persistence.version !== 1 ||
        !d ||
        typeof d !== "object" ||
        Array.isArray(d) ||
        d.host !== host ||
        typeof d.resource !== "string"
      )
        throw new Error("Invalid session handle for this AHP host");
      uri = d.resource;
    } else uri = "ahp-session:/" + randomUUID();
    const c = await acquire();
    try {
      if (!input.persistence)
        await c.request("createSession", {
          channel: uri,
          workingDirectories: [pathToFileURL(input.config.cwd).href],
        });
      const info = await c.subscribe(uri);
      const state = info.result.snapshot?.state as SessionState | undefined;
      await info.subscription.close();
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
        channel,
        state: chat,
        model: input.config.model,
      };
      sessions.set(id, live);
      emit({
        type: "session.opened",
        sessionId: id,
        requestId: input.requestId,
        cwd: input.config.cwd,
        title: state?.title,
        restoration: "core",
        capabilities,
        persistence: { version: 1, data: { resource: uri, host } },
      });
      if (input.history === "replay")
        for (const t of chat.turns) {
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
    async send(i) {
      try {
        if (i.type === "catalog") {
          emit({
            type: "catalog",
            requestId: i.requestId,
            catalog: { models: [], modes: [] },
          });
          return;
        }
        if (i.type === "sessions") return await list(i);
        if (i.type === "session.open") return await open(i);
        if (!("sessionId" in i)) throw new Error("Unsupported request");
        const live = sessions.get(i.sessionId);
        if (!live) throw new Error("Session is not connected");
        if (i.type === "session.prompt") {
          const p = i.prompt;
          if (live.state.activeTurn || live.pending)
            throw new Error("The host already has an active turn");
          if (
            p.input.type !== "message" ||
            p.input.content.some((x) => x.type !== "text")
          )
            throw new Error("Only text prompts are supported");
          const turnId = randomUUID();
          live.client.dispatch(live.channel, {
            type: ActionType.ChatTurnStarted,
            turnId,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: MessageKind.User },
              text: p.input.content
                .filter((x) => x.type === "text")
                .map((x) => x.text)
                .join("\n"),
              ...(live.model ? { model: { id: live.model } } : {}),
            },
          });
          live.pending = turnId;
          live.localPrompt = { turnId, clientMessageId: p.clientMessageId };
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
        if (i.type === "session.close") {
          sessions.delete(i.sessionId);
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
    async close() {
      closed = true;
      sessions.clear();
      await Promise.all([...clients].map(release));
      listeners.clear();
    },
  };
}
