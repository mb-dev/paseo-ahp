import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
export async function endpoint() {
  let value = process.env.PASEO_AHP_URL;
  if (!value) {
    const file = join(
      process.env.PASEO_HOME || join(homedir(), ".paseo"),
      "ahp.json",
    );
    try {
      value = JSON.parse(await readFile(file, "utf8")).url;
    } catch {
      throw new Error(
        "Set PASEO_AHP_URL or configure ahp.json in the Paseo home.",
      );
    }
  }
  const url = URL.parse(value || "");
  if (!url || !["ws:", "wss:"].includes(url.protocol))
    throw new Error("Expected a ws:// or wss:// AHP endpoint.");
  return url;
}
