import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";

/** Option keys that pick where pi-ahp runs a new session, set from an agent profile's `options`. */
const PLACEMENT_KEYS = ["sandbox", "toolPolicy"] as const;
/** pi-ahp's limit on one context value. */
const MAX_CONTEXT_VALUE = 4096;

/**
 * The `createSession` config for a new session: the sandbox and rule set the agent's options
 * name, plus who the session is, passed into a sandbox as `PI_AHP_CTX_*`. A host without
 * sandboxes ignores keys it does not know. Only new sessions send it: the host keeps a session's
 * placement, so a resume cannot move it.
 */
export function createSessionConfig(
  config: Pick<ProviderSessionConfig, "env" | "providerOptions" | "title">,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const key of PLACEMENT_KEYS) {
    const value = config.providerOptions?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string")
      throw new Error(`The ${key} option must be a name from pi-ahp's sandboxes.json`);
    out[key] = value;
  }
  const context: Record<string, string> = {};
  const add = (key: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) context[key] = trimmed.slice(0, MAX_CONTEXT_VALUE);
  };
  add("paseoAgentId", config.env.PASEO_AGENT_ID);
  add("paseoWorkspaceId", config.env.PASEO_WORKSPACE_ID);
  add("paseoAgentTitle", config.title);
  if (Object.keys(context).length > 0) out.context = context;
  return Object.keys(out).length > 0 ? out : undefined;
}
