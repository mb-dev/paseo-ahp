import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import {
  MessageKind,
  MessageAttachmentKind,
  type Message,
  type ModelSelection,
} from "@microsoft/agent-host-protocol";

export function makeMessage(
  prompt: ProviderPrompt,
  model?: ModelSelection,
): Message {
  const input = prompt.input;
  const message: Message = {
    origin: { kind: MessageKind.User },
    text: "",
    ...(model ? { model } : {}),
  };
  if (input.type === "command") {
    message.text =
      "/" +
      input.name.replace(/^\//, "") +
      (input.arguments ? " " + input.arguments : "");
    return message;
  }
  const text: string[] = [];
  for (const part of input.content) {
    if (part.type === "text") text.push(part.text);
    else if (part.type === "image") {
      (message.attachments ??= []).push({
        type: MessageAttachmentKind.EmbeddedResource,
        label: "Image",
        data: part.data,
        contentType: part.mimeType,
      });
    } else throw new Error("Unsupported AHP attachment: " + part.type);
  }
  message.text = text.join("\n");
  return message;
}
