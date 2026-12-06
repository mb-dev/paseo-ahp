import type { ActiveTurn, Turn } from "@microsoft/agent-host-protocol";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
export function timeline(
  turn: Turn | ActiveTurn,
  clientMessageId?: string,
): ProviderTimelineItem[] {
  const items: ProviderTimelineItem[] = [
    {
      type: "user_message",
      id: turn.id,
      text: turn.message.text,
      clientMessageId,
    },
  ];
  for (const p of turn.responseParts) {
    if (p.kind === "markdown" || p.kind === "reasoning") {
      items.push({
        type: p.kind === "markdown" ? "assistant_message" : "reasoning",
        id: turn.id + "/" + p.id,
        text: p.content,
      });
    } else if (p.kind === "toolCall") {
      const t = p.toolCall;
      const status =
        t.status === "completed"
          ? t.success
            ? "completed"
            : "failed"
          : t.status === "cancelled"
            ? "canceled"
            : "running";
      const detail = {
        type: "plain_text" as const,
        label: t.displayName,
        text: t.status,
      };
      const base = {
        type: "tool_call" as const,
        id: turn.id + "/" + t.toolCallId,
        callId: t.toolCallId,
        name: t.toolName,
        detail,
      };
      items.push(
        status === "failed"
          ? { ...base, status, error: "Tool failed" }
          : { ...base, status, error: null },
      );
    } else if (p.kind === "error") {
      items.push({
        type: "error",
        id: turn.id + "/error",
        message: p.error.message,
      });
    }
  }
  return items;
}
