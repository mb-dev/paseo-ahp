import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { dial } from "./transport.ts";
import { endpoint } from "./endpoint.ts";
import { connection } from "./connection.ts";
export const provider: ProviderRegistration = {
  id: "ahp",
  label: "Agent Host Protocol",
  catalogRefresh: "on_demand",
  async status() {
    try {
      const client = await dial(await endpoint(), 5000);
      await client.shutdown();
      return { available: true };
    } catch (e) {
      return {
        available: false,
        diagnostic: e instanceof Error ? e.message : String(e),
      };
    }
  },
  async connect(r) {
    if (!r.versions.includes(1)) throw new Error("Unsupported Paseo protocol");
    return connection(await endpoint(), r.capabilities);
  },
};
