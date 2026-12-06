import { randomUUID } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

export async function dial(url: URL) {
  const transport = await WebSocketTransport.connect(url);
  const client = new AhpClient(transport);
  try {
    client.connect();
    await client.initialize({
      clientId: randomUUID(),
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    });
    return client;
  } catch (e) {
    await client.shutdown();
    throw e;
  }
}
