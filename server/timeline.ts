import type { ActiveTurn, Turn } from "@microsoft/agent-host-protocol";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
export function timeline(
  turn: Turn | ActiveTurn,
  clientMessageId?: string,
): ProviderTimelineItem[] {
  const items: ProviderTimelineItem[] = [
    {
      type: "user_message",
      id: turn.id,
      text: [
        turn.message.text,
        ...(turn.message.attachments ?? []).map((a) => "[" + a.label + "]"),
      ]
        .filter(Boolean)
        .join("\n"),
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
      const input = "toolInput" in t ? t.toolInput : undefined;
      const output = ("content" in t ? t.content : undefined)
        ?.map((part) =>
          part.type === "text"
            ? part.text
            : part.type === "embeddedResource"
              ? "[" + part.contentType + "]"
              : JSON.stringify(part),
        )
        .join("\n");
      const structured =
        "structuredContent" in t ? t.structuredContent : undefined;
      const base = {
        type: "tool_call" as const,
        id: turn.id + "/" + t.toolCallId,
        callId: t.toolCallId,
        name: t.contributor ? "mcp__" + t.toolName : t.toolName,
        detail: toolDetail(t, input, output, structured),
      };
      items.push(
        status === "failed"
          ? { ...base, status, error: "Tool failed" }
          : { ...base, status, error: null },
      );
    } else if (p.kind === "systemNotification") {
      items.push({
        type: "assistant_message",
        id: turn.id + "/notice/" + items.length,
        text: typeof p.content === "string" ? p.content : p.content.markdown,
      });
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

type JsonValue = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

type ToolCall = Extract<
  (Turn | ActiveTurn)["responseParts"][number],
  { kind: "toolCall" }
>["toolCall"];

/**
 * Pi's built-in tools in Paseo's own views. pi-ahp sends each one's subject as
 * `toolInput`: the command for bash, the path for files, the search for grep and find.
 * A client tool (Paseo's MCP tools) keeps its JSON arguments, so Paseo names the call.
 */
function toolDetail(
  t: ToolCall,
  input: string | { uri: string } | undefined,
  output: string | undefined,
  structured: Record<string, unknown> | undefined,
): ProviderToolCallDetail {
  const subject = typeof input === "string" ? input : undefined;
  if (t.contributor)
    return {
      type: "unknown",
      input: parseJson(subject) ?? null,
      output: (structured as JsonValue | undefined) ?? output ?? null,
    };
  if (subject)
    switch (t.toolName) {
      case "bash":
        return { type: "shell", command: subject, output };
      case "read":
        return { type: "read", filePath: subject, content: output };
      case "write":
        return { type: "write", filePath: subject };
      case "edit":
        return { type: "edit", filePath: subject, unifiedDiff: output };
      case "grep":
        return {
          type: "search",
          query: subject,
          toolName: "grep",
          content: output,
        };
      case "find":
        return {
          type: "search",
          query: subject,
          toolName: "glob",
          content: output,
        };
    }
  return {
    type: "plain_text",
    label: t.displayName,
    text:
      [subject ?? (input ? JSON.stringify(input) : undefined), output]
        .filter(Boolean)
        .join("\n") || t.status,
  };
}

function parseJson(text: string | undefined): JsonValue | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}
