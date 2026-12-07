import assert from "node:assert/strict";
import test from "node:test";
import { makeMessage } from "../server/prompt.ts";
import { pendingPermissions } from "../server/permissions.ts";
import {
  MessageKind,
  ResponsePartKind,
  type ActiveTurn,
} from "@microsoft/agent-host-protocol";

test("forwards images, thinking selection and plain slash commands", () => {
  const model = { id: "pi/example", config: { thinkingLevel: "high" } };
  const msg = makeMessage(
    {
      clientMessageId: "message",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "text", text: "describe" },
          { type: "image", data: "YQ==", mimeType: "image/png" },
        ],
      },
    },
    model,
  );
  assert.deepEqual(msg.model, model);
  assert.deepEqual(msg.attachments, [
    {
      type: "embeddedResource",
      label: "Image",
      contentType: "image/png",
      data: "YQ==",
    },
  ]);
  assert.equal(
    makeMessage({
      clientMessageId: "cmd",
      delivery: "auto",
      input: { type: "command", name: "skill:example", arguments: "notes" },
    }).text,
    "/skill:example notes",
  );
});

test("only explicit outstanding confirmation requests accept a user decision", () => {
  const turn: ActiveTurn = {
    id: "turn",
    startedAt: "2026-01-01T00:00:00.000Z",
    message: { origin: { kind: MessageKind.User }, text: "hello" },
    usage: undefined,
    responseParts: [
      {
        kind: ResponsePartKind.InputRequest,
        request: { id: "approval", message: "Continue?" },
      },
    ],
  };
  const items = pendingPermissions(turn);
  assert.equal(items.size, 1);
  const item = [...items.values()][0];
  assert.deepEqual(item.answer({ behavior: "deny" }), {
    type: "chat/inputCompleted",
    requestId: "approval",
    response: "decline",
  });
  assert.deepEqual(item.answer({ behavior: "allow" }), {
    type: "chat/inputCompleted",
    requestId: "approval",
    response: "accept",
  });
});
