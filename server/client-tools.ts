/**
 * Offers the session's MCP tools to the AHP host as client tools.
 *
 * Paseo hands each session its MCP servers, including its own `paseo` server
 * with the agent's tools (create agents, message them, heartbeats). The plugin
 * connects to the HTTP ones, publishes their tools with
 * `session/activeClientSet`, runs the calls the host routes back to this
 * client, and answers with `chat/toolCallComplete`. Credentials stay in the
 * plugin: the host only sees tool definitions and results.
 *
 * A host without client tools rejects `session/activeClientSet`. The session
 * then carries on without them.
 *
 * @see https://microsoft.github.io/agent-host-protocol/guide/customizations#client-provided-tools
 */

import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import {
  ActionType,
  type ToolCallResult,
  ToolCallStatus,
  type ToolDefinition,
  type ToolResultContent,
  ToolResultContentType,
} from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type CallResult = Awaited<ReturnType<Client["callTool"]>>;

/** One MCP server's tools as this client offers them. */
interface Server {
  readonly name: string;
  readonly client: Client;
  readonly tools: readonly ToolDefinition[];
}

export interface ClientTools {
  /** The tool definitions published to the host. */
  readonly tools: readonly ToolDefinition[];
  /** Runs a call the host routed to this client, if the tool is one of ours. */
  run(name: string, input: unknown): Promise<ToolCallResult> | undefined;
  close(): Promise<void>;
}

/** Tool names are namespaced by server, as `<server>__<tool>`, so two servers cannot collide. */
export function offeredName(server: string, tool: string): string {
  return `${server}__${tool}`;
}

/**
 * Connects to the session's HTTP MCP servers and lists their tools.
 * A server that cannot be reached is skipped and reported through `warn`.
 */
export async function connectClientTools(
  servers: Readonly<Record<string, ProviderMcpServerConfig>>,
  warn: (message: string) => void,
  connect: (name: string, config: ProviderMcpServerConfig) => Promise<Client> = connectServer,
): Promise<ClientTools> {
  const connected: Server[] = [];
  for (const [name, config] of Object.entries(servers)) {
    // pi runs stdio servers itself through its own MCP configuration.
    if (config.type !== "http") continue;
    try {
      const client = await connect(name, config);
      const { tools } = await client.listTools();
      connected.push({
        name,
        client,
        tools: tools.map((tool) => ({
          name: offeredName(name, tool.name),
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema as ToolDefinition["inputSchema"],
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        })),
      });
    } catch (e) {
      warn(`MCP server ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    tools: connected.flatMap((server) => server.tools),
    run(name, input) {
      for (const server of connected) {
        const prefix = `${server.name}__`;
        if (!name.startsWith(prefix)) continue;
        const tool = name.slice(prefix.length);
        if (!server.tools.some((t) => t.name === name)) continue;
        return server.client
          .callTool({ name: tool, arguments: (input ?? {}) as Record<string, unknown> })
          .then((result) => ahpResult(tool, result))
          .catch((e) => failure(tool, e instanceof Error ? e.message : String(e)));
      }
      return undefined;
    },
    async close() {
      await Promise.allSettled(connected.map((server) => server.client.close()));
    },
  };
}

async function connectServer(name: string, config: ProviderMcpServerConfig): Promise<Client> {
  if (config.type !== "http") throw new Error(`${config.type} servers are not supported`);
  const client = new Client({ name: `paseo-ahp/${name}`, version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: { ...config.headers } },
    }),
  );
  return client;
}

/** An MCP tool result as an AHP tool call result. */
export function ahpResult(tool: string, result: CallResult): ToolCallResult {
  const content: ToolResultContent[] = [];
  for (const block of (result.content ?? []) as { type: string; text?: string; data?: string; mimeType?: string }[]) {
    if (block.type === "text" && typeof block.text === "string") {
      content.push({ type: ToolResultContentType.Text, text: block.text });
    } else if ((block.type === "image" || block.type === "audio") && block.data && block.mimeType) {
      content.push({ type: ToolResultContentType.EmbeddedResource, data: block.data, contentType: block.mimeType });
    }
  }
  const failed = result.isError === true;
  const text = content.flatMap((block) => (block.type === ToolResultContentType.Text ? [block.text] : [])).join("\n");
  return {
    success: !failed,
    pastTenseMessage: failed ? `${tool} failed` : `Ran ${tool}`,
    ...(content.length ? { content } : {}),
    ...(result.structuredContent ? { structuredContent: result.structuredContent as Record<string, unknown> } : {}),
    ...(failed ? { error: { message: text || `${tool} failed` } } : {}),
  };
}

function failure(tool: string, message: string): ToolCallResult {
  return { success: false, pastTenseMessage: `${tool} failed`, error: { message } };
}

/**
 * Publishes the tools on `session` and returns whether the host accepted them.
 * A host that does not support client tools rejects the action.
 */
export async function publish(
  client: AhpClient,
  session: string,
  clientId: string,
  tools: readonly ToolDefinition[],
): Promise<boolean> {
  // A host keeps a client active only while it subscribes to the session.
  const { subscription: events } = await client.subscribe(session);
  const { clientSeq } = client.dispatch(session, {
    type: ActionType.SessionActiveClientSet,
    activeClient: { clientId, displayName: "Paseo", tools: [...tools] },
  });
  try {
    while (true) {
      const event = await events.next();
      if (event.done) return false;
      if (event.value.type !== "action") continue;
      const envelope = event.value.params;
      if (envelope.origin?.clientId === clientId && envelope.origin.clientSeq === clientSeq) {
        if (!envelope.rejectionReason) return true;
        await client.unsubscribe(session);
        return false;
      }
    }
  } finally {
    await events.close();
  }
}

/** A tool call that the host routed to this client and is now running. */
export function ownedRunningCall(
  call: { status: string; toolCallId: string; toolName: string; contributor?: { kind: string; clientId?: string }; toolInput?: unknown },
  clientId: string,
): { toolCallId: string; toolName: string; input: unknown } | undefined {
  if (call.status !== ToolCallStatus.Running) return undefined;
  if (call.contributor?.kind !== "client" || call.contributor.clientId !== clientId) return undefined;
  let input: unknown = {};
  if (typeof call.toolInput === "string") {
    try {
      input = JSON.parse(call.toolInput);
    } catch {
      input = {};
    }
  }
  return { toolCallId: call.toolCallId, toolName: call.toolName, input };
}
