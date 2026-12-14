import type {
  ProviderCommand,
  ProviderModel,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import {
  CompletionItemKind,
  type CompletionsResult,
  type Customization,
  CustomizationType,
  type SessionState,
  type UsageInfo,
} from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";

/**
 * Pi's skills and prompt templates, as the host lists them in the session's
 * customizations. Pi runs a skill as `/skill:<name>` and a prompt as `/<name>`.
 */
export function commandsOf(
  customizations: readonly Customization[] | undefined,
): ProviderCommand[] {
  const commands = new Map<string, ProviderCommand>();
  for (const child of (customizations ?? []).flatMap((c) => c.children ?? [])) {
    if (child.type !== CustomizationType.Skill && child.type !== CustomizationType.Prompt)
      continue;
    // Pi reads a command up to its first space, so a name with one cannot run.
    if (/\s/u.test(child.name)) continue;
    const name = child.type === CustomizationType.Skill ? "skill:" + child.name : child.name;
    if (commands.has(name)) continue;
    const hint = child._meta?.argumentHint;
    commands.set(name, {
      name,
      description: child.description ?? "",
      kind: child.type === CustomizationType.Skill ? "skill" : "command",
      ...(typeof hint === "string" ? { argumentHint: hint } : {}),
    });
  }
  return [...commands.values()];
}

/**
 * Adds the commands the host completes after `/` that the customizations do not
 * list, such as those pi's extensions registered. AHP has no customization for
 * extensions; pi-ahp offers their commands only as completions.
 */
export function withCompletedCommands(
  commands: readonly ProviderCommand[],
  completions: CompletionsResult | undefined,
): ProviderCommand[] {
  const all = [...commands];
  const names = new Set(commands.map((c) => c.name));
  for (const item of completions?.items ?? []) {
    const name = /^\/(\S+)\s*$/u.exec(item.insertText)?.[1];
    if (!name || names.has(name)) continue;
    names.add(name);
    const description = item.attachment._meta?.description;
    all.push({
      name,
      description: typeof description === "string" ? description : "",
      kind: "command",
    });
  }
  return all;
}

/** What the host completes for a bare `/` on the chat, or nothing if it cannot say. */
export async function readSlashCompletions(
  client: AhpClient,
  chat: string,
): Promise<CompletionsResult | undefined> {
  try {
    return await client.request("completions", {
      kind: CompletionItemKind.UserMessage,
      channel: chat,
      text: "/",
      offset: 1,
    });
  } catch {
    // A host without completions still has its customizations' commands.
    return undefined;
  }
}

/** Reads the session's customizations from a fresh snapshot of its channel. */
export async function readCustomizations(client: AhpClient, session: string) {
  const { result, subscription } = await client.subscribe(session);
  await subscription.close();
  return (result.snapshot?.state as SessionState | undefined)?.customizations;
}

/**
 * A turn's usage as Paseo shows it, with the context it leaves in use.
 *
 * Pi counts a model call's input, cache reads, cache writes and output against
 * the context window. AHP usage has no slot for cache writes; pi-ahp sends them
 * in `_meta.cacheWriteTokens`, and a host that does not leaves them out.
 */
export function usageOf(
  u: UsageInfo,
  model: ProviderModel | undefined,
): ProviderUsage {
  const cacheWrite = u._meta?.cacheWriteTokens;
  const used =
    (u.inputTokens ?? 0) +
    (u.cacheReadTokens ?? 0) +
    (typeof cacheWrite === "number" ? cacheWrite : 0) +
    (u.outputTokens ?? 0);
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cachedInputTokens: u.cacheReadTokens,
    ...(model?.contextWindowMaxTokens
      ? { contextWindowMaxTokens: model.contextWindowMaxTokens }
      : {}),
    ...(used > 0 ? { contextWindowUsedTokens: used } : {}),
  };
}
