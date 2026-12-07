import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import type { RootState } from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";

export async function readModels(
  client: AhpClient,
  provider?: string,
): Promise<ProviderModel[]> {
  const channel = "ahp-root://";
  const { result, subscription } = await client.subscribe(channel);
  try {
    const root = result.snapshot?.state as RootState | undefined;
    if (!Array.isArray(root?.agents))
      throw new Error("AHP host did not return its model catalog");
    const models = new Map<string, ProviderModel>();
    for (const agent of root.agents) {
      if (provider && agent.provider !== provider) continue;
      for (const model of agent.models) {
        if (models.has(model.id)) continue;
        const thinking = model.configSchema?.properties?.thinkingLevel;
        const thinkingOptions =
          thinking?.type === "string" && !thinking.readOnly
            ? thinking.enum?.flatMap((id, index) =>
                typeof id === "string"
                  ? [
                      {
                        id,
                        label: thinking.enumLabels?.[index] ?? id,
                        isDefault: id === thinking.default,
                      },
                    ]
                  : [],
              )
            : undefined;
        models.set(model.id, {
          id: model.id,
          label: model.name,
          thinkingOptions,
          defaultThinkingOptionId: thinkingOptions?.find((o) => o.isDefault)
            ?.id,
          description: model.vendor,
          contextWindowMaxTokens: model.maxContextWindow,
          isSelectable: model.policyState !== "disabled",
        });
      }
    }
    return [...models.values()];
  } finally {
    await subscription.close();
    await client.unsubscribe(channel);
  }
}
