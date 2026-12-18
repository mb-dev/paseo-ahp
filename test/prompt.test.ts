import assert from "node:assert/strict";
import test from "node:test";
import { makeMessage } from "../server/prompt.ts";
import { timeline } from "../server/timeline.ts";
import { commandsOf, usageOf, withCompletedCommands } from "../server/session-info.ts";
import { CustomizationType, type Customization } from "@microsoft/agent-host-protocol";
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

test("shows pi's built-in tools in Paseo's views", () => {
  const call = (toolName: string, toolInput: string, text: string) => ({
    kind: "toolCall",
    id: toolName,
    toolCall: {
      status: "completed",
      toolCallId: toolName,
      toolName,
      displayName: toolName,
      invocationMessage: "",
      toolInput,
      success: true,
      pastTenseMessage: "",
      content: [{ type: "text", text }],
    },
  });
  const turn = {
    id: "t",
    message: { text: "go" },
    responseParts: [
      call("bash", "ls -la", "total 0"),
      call("read", "a.ts", "const a = 1;"),
      call("edit", "a.ts", "@@ -1 +1 @@"),
      call("grep", "foo in src", "src/a.ts:1"),
      call("todo", '{"x":1}', "ok"),
    ],
  } as unknown as Parameters<typeof timeline>[0];
  const details = timeline(turn).flatMap((i) => (i.type === "tool_call" ? [i.detail] : []));
  assert.deepEqual(details, [
    { type: "shell", command: "ls -la", output: "total 0" },
    { type: "read", filePath: "a.ts", content: "const a = 1;" },
    { type: "edit", filePath: "a.ts", unifiedDiff: "@@ -1 +1 @@" },
    { type: "search", query: "foo in src", toolName: "grep", content: "src/a.ts:1" },
    { type: "plain_text", label: "todo", text: '{"x":1}\nok' },
  ]);
});

test("shows the Antigravity agent's tools in Paseo's views", () => {
  const call = (kind: string, title: string, text?: string) => ({
    kind: "toolCall",
    id: title,
    toolCall: {
      status: "completed",
      toolCallId: title,
      toolName: "antigravity_tool",
      displayName: "antigravity_tool",
      invocationMessage: "",
      toolInput: JSON.stringify({ kind, title }, null, 2),
      success: true,
      pastTenseMessage: "",
      ...(text === undefined ? {} : { content: [{ type: "text", text }] }),
    },
  });
  const turn = {
    id: "t",
    message: { text: "go" },
    responseParts: [
      call("execute", "git status -sb", "Command exited with code 0.\n\nCommand output:\n## main"),
      call("execute", "false", "Command exited with code 1."),
      call("read", "File src/a.ts", "Showing lines 1-2 of 2\n1: const a = 1;"),
      call("edit", "File docs/b.md", "Edited /w/docs/b.md"),
      call("search", '"pi \\"ahp\\"" on Web', "results"),
      call("search", "TODO in src"),
      call("think", "Planning the change"),
      call("fetch", ""),
    ],
  } as unknown as Parameters<typeof timeline>[0];
  const details = timeline(turn).flatMap((i) => (i.type === "tool_call" ? [i.detail] : []));
  assert.deepEqual(details, [
    { type: "shell", command: "git status -sb", exitCode: 0, output: "## main" },
    { type: "shell", command: "false", exitCode: 1 },
    { type: "read", filePath: "src/a.ts", content: "Showing lines 1-2 of 2\n1: const a = 1;" },
    { type: "edit", filePath: "docs/b.md" },
    { type: "search", query: 'pi "ahp"', toolName: "web_search", content: "results" },
    { type: "search", query: "TODO in src", toolName: "search" },
    { type: "plain_text", label: "Planning the change", icon: "brain" },
    { type: "plain_text", label: "fetch", icon: "search" },
  ]);
});

test("lists pi's skills and prompts from the session's customizations", () => {
  const customizations = [
    {
      type: CustomizationType.Directory,
      children: [
        { type: CustomizationType.Skill, name: "notes", description: "Take notes" },
        { type: CustomizationType.Prompt, name: "review", description: "Review", _meta: { argumentHint: "<file>" } },
        { type: CustomizationType.Prompt, name: "two words", description: "Cannot run" },
      ],
    },
  ] as unknown as Customization[];
  assert.deepEqual(commandsOf(customizations), [
    { name: "skill:notes", description: "Take notes", kind: "skill" },
    { name: "review", description: "Review", kind: "command", argumentHint: "<file>" },
  ]);
  assert.deepEqual(commandsOf(undefined), []);
});

test("counts the whole prompt and the reply as the context a turn leaves in use", () => {
  const model = { id: "m", label: "M", contextWindowMaxTokens: 200000 };
  // inputTokens already includes the cached part; adding cacheReadTokens again would count it twice.
  assert.deepEqual(
    usageOf({ inputTokens: 25009, outputTokens: 96, cacheReadTokens: 24654 }, model),
    {
      inputTokens: 25009,
      outputTokens: 96,
      cachedInputTokens: 24654,
      contextWindowMaxTokens: 200000,
      contextWindowUsedTokens: 25105,
    },
  );
  // An unknown model has no window.
  assert.deepEqual(usageOf({ inputTokens: 10, outputTokens: 5 }, undefined), {
    inputTokens: 10,
    outputTokens: 5,
    cachedInputTokens: undefined,
    contextWindowUsedTokens: 15,
  });
});

test("adds the commands the host completes after / that the customizations do not list", () => {
  const listed = [{ name: "skill:notes", description: "Take notes", kind: "skill" as const }];
  const completions = {
    items: [
      { insertText: "/skill:notes ", attachment: { type: "resource", label: "/skill:notes", _meta: {} } },
      { insertText: "/rename ", attachment: { type: "resource", label: "/rename", _meta: { description: "Set the session name" } } },
      { insertText: "@file.ts", attachment: { type: "resource", label: "file.ts" } },
    ],
  } as never;
  assert.deepEqual(withCompletedCommands(listed, completions), [
    { name: "skill:notes", description: "Take notes", kind: "skill" },
    { name: "rename", description: "Set the session name", kind: "command" },
  ]);
  assert.deepEqual(withCompletedCommands(listed, undefined), listed);
});
