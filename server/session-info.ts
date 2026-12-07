import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import type {
  ProviderCommand,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { supportsSessionInfo } from "./transport.ts";

export async function readSessionInfo(client: AhpClient, channel: string) {
  if (!supportsSessionInfo.has(client)) return;
  const info: unknown = await client.request(
    "x-pi/session-info" as never,
    { channel } as never,
  );
  if (
    !info ||
    typeof info !== "object" ||
    !("commands" in info) ||
    !Array.isArray(info.commands)
  )
    throw new Error("Invalid Pi session info");
  const commands: ProviderCommand[] = info.commands.flatMap((c) =>
    c && typeof c.name === "string" && typeof c.description === "string"
      ? [
          {
            name: c.name,
            description: c.description,
            kind: c.source === "skill" ? "skill" : "command",
          },
        ]
      : [],
  );
  let usage: ProviderUsage | undefined;
  if ("context" in info && info.context && typeof info.context === "object") {
    const ctx = info.context;
    if ("contextWindow" in ctx && typeof ctx.contextWindow === "number") {
      usage = { contextWindowMaxTokens: ctx.contextWindow };
      if ("tokens" in ctx && typeof ctx.tokens === "number")
        usage.contextWindowUsedTokens = ctx.tokens;
    }
  }
  return { commands, usage };
}
