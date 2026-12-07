import { randomUUID } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

export const clientIds = new WeakMap<AhpClient, string>();
export const supportsSessionInfo = new WeakSet<AhpClient>();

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
