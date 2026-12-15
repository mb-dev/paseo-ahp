import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The URL a test host printed, with its token. pi-ahp prints the token only
 * to a terminal; to a pipe it names its settings file instead, so the token is
 * read from there. A host that printed the token keeps it.
 */
export function hostUrl(printed: string, ahpDir: string): URL {
  // The placeholder holds a space, so the printed address is cut inside it: drop any `<…`.
  const url = new URL(printed.replace(/\?token=<.*$/u, ""));
  if (url.searchParams.has("token")) return url;
  const settings = JSON.parse(readFileSync(join(ahpDir, "settings.json"), "utf8")) as {
    token?: string | null;
  };
  if (settings.token) url.searchParams.set("token", settings.token);
  return url;
}
