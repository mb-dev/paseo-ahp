import { randomUUID } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

export const clientIds = new WeakMap<AhpClient, string>();
export const supportsSessionInfo = new WeakSet<AhpClient>();

/**
 * Reopens a dropped connection as the same client, so the host keeps its
 * active-client place and the tool calls it was running. `attach` runs before
 * the reconnect request, so no event sent in reply is missed.
 */
export async function redial(
  url: URL,
  clientId: string,
  lastSeenServerSeq: number,
  subscriptions: readonly string[],
  attach: (client: AhpClient) => void,
) {
  const transport = await WebSocketTransport.connect(url);
  const client = new AhpClient(transport);
  try {
    client.connect();
    clientIds.set(client, clientId);
    attach(client);
    const result = await client.reconnect({ clientId, lastSeenServerSeq, subscriptions: [...subscriptions] });
    return { client, result };
  } catch (e) {
    await client.shutdown();
    throw e;
  }
}

export async function dial(url: URL, requestTimeoutMs?: number) {
  const transport = await WebSocketTransport.connect(url);
  const client = new AhpClient(transport, { requestTimeoutMs });
  try {
    client.connect();
    const clientId = randomUUID();
    clientIds.set(client, clientId);
    const init = await client.initialize({
      clientId,
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    });
    if (init._meta?.["pi.sessionInfo"] === 1) supportsSessionInfo.add(client);
    return client;
  } catch (e) {
    await client.shutdown();
    throw e;
  }
}
