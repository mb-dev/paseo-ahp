import {
  ActionType,
  ChatInputResponseKind,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
  type ActiveTurn,
  type ChatAction,
  type StringOrMarkdown,
} from "@microsoft/agent-host-protocol";
import type {
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";

const display = (text: StringOrMarkdown) =>
  typeof text === "string" ? text : text.markdown;
export function pendingPermissions(turn?: ActiveTurn) {
  const pending = new Map<
    string,
    {
      request: ProviderPermissionRequest;
      answer: (response: ProviderPermissionResponse) => ChatAction;
    }
  >();
  if (!turn) return pending;
  for (const part of turn.responseParts) {
    if (
      part.kind === "inputRequest" &&
      !part.response &&
      !part.request.questions?.length
    ) {
      const q = part.request;
      const id = JSON.stringify([turn.id, "input", q.id]);
      pending.set(id, {
        request: {
          id,
          kind: "question",
          name: "confirm",
          title: q.message || "Confirm request",
          description: q.url,
        },
        answer(response) {
          return {
            type: ActionType.ChatInputCompleted,
            requestId: q.id,
            response:
              response.behavior === "allow"
                ? ChatInputResponseKind.Accept
                : ChatInputResponseKind.Decline,
          };
        },
      });
      continue;
    }
    if (part.kind !== "toolCall") continue;
    const t = part.toolCall;
    if (
      t.status !== "pending-confirmation" &&
      t.status !== "pending-result-confirmation"
    )
      continue;
    const ids = { turnId: turn.id, toolCallId: t.toolCallId };
    const id = JSON.stringify([turn.id, t.toolCallId, t.status]);
    const options = t.status === "pending-confirmation" ? t.options : undefined;
    const request: ProviderPermissionRequest = {
      id,
      kind: "tool",
      name: t.toolName,
      title:
        t.status === "pending-confirmation"
          ? display(t.confirmationTitle ?? t.invocationMessage)
          : "Release result from " + t.displayName,
      description: display(t.invocationMessage),
      detail: {
        type: "plain_text",
        label: t.displayName,
        text:
          typeof t.toolInput === "string"
            ? t.toolInput
            : (JSON.stringify(t.toolInput) ?? ""),
      },
      actions: options?.map((o) => ({
        id: o.id,
        label: o.label,
        behavior: o.kind === "approve" ? "allow" : "deny",
      })),
    };
    pending.set(id, {
      request,
      answer(response) {
        const approved = response.behavior === "allow";
        if (
          approved &&
          (response.updatedInput || response.updatedPermissions?.length)
        )
          throw new Error("Edited approvals are unsupported");
        const selected = response.selectedActionId;
        if (
          options?.length &&
          !options.some(
            (o) => o.id === selected && (o.kind === "approve") === approved,
          )
        )
          throw new Error("Select a confirmation option offered by the host");
        if (t.status === "pending-result-confirmation")
          return {
            type: ActionType.ChatToolCallResultConfirmed,
            ...ids,
            approved,
          };
        const option = options?.length ? { selectedOptionId: selected } : {};
        return approved
          ? {
              type: ActionType.ChatToolCallConfirmed,
              ...ids,
              ...option,
              approved: true,
              confirmed: ToolCallConfirmationReason.UserAction,
            }
          : {
              type: ActionType.ChatToolCallConfirmed,
              ...ids,
              ...option,
              approved: false,
              reason: ToolCallCancellationReason.Denied,
              reasonMessage: response.message,
            };
      },
    });
  }
  return pending;
}
