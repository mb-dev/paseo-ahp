/**
 * The session's MCP tools offered to the AHP host as client tools, end to end:
 * a real pi-ahp host (`PI_AHP_BIN`), a scripted model, and a small MCP server
 * standing in for Paseo's own.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { connection } from "../server/connection.ts";
import { hostUrl } from "./host-url.ts";
import { ahpResult, offeredName } from "../server/client-tools.ts";

test("maps MCP results to AHP results", () => {
  assert.equal(offeredName("paseo", "create_agent"), "paseo__create_agent");
  assert.deepEqual(ahpResult("echo", { content: [{ type: "text", text: "hi" }] }), {
    success: true,
    pastTenseMessage: "Ran echo",
    content: [{ type: "text", text: "hi" }],
  });
  assert.deepEqual(ahpResult("echo", { content: [{ type: "text", text: "boom" }], isError: true }), {
    success: false,
    pastTenseMessage: "echo failed",
    content: [{ type: "text", text: "boom" }],
    error: { message: "boom" },
  });
});

/**
 * A pi extension with a scripted model. Its turns are read from `script.json`
 * in the agent directory: a turn either calls a tool whose name ends with
 * `match`, or replies with text that includes the last tool result.
 */
const SCRIPTED_MODEL = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
export default function (pi) {
  const faux = createFauxCore({ provider: "scripted", models: [{ id: "model" }] });
  const step = (context) => {
    const tools = new Set();
    for (const m of context.messages) if (m.role === "system") {
      for (const t of m.toolsAdded ?? []) tools.add(t.name);
      for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
    }
    const last = context.messages.findLast((m) => m.role === "toolResult");
    const turns = context.messages.filter((m) => m.role === "user").length;
    const script = JSON.parse(readFileSync(join(getAgentDir(), "script.json"), "utf8"));
    const answered = last && context.messages.at(-1)?.role !== "user";
    if (answered) {
      const text = last.content.map((c) => c.text ?? "").join("");
      return fauxAssistantMessage("result: " + text + (last.isError ? " (error)" : ""));
    }
    const match = script[turns - 1];
    const name = [...tools].find((t) => t.endsWith(match));
    if (!name) return fauxAssistantMessage("no tool " + match + " in " + [...tools].join(","));
    return fauxAssistantMessage(fauxToolCall(name, { text: "hi" }), { stopReason: "toolUse" });
  };
  faux.setResponses(Array.from({ length: 50 }, () => step));
  pi.registerProvider({
    id: "scripted",
    name: "Scripted",
    auth: { apiKey: { name: "none", resolve: () => Promise.resolve({ auth: {}, source: "test" }) } },
    getModels: () => faux.models,
    stream: faux.stream,
    streamSimple: faux.streamSimple,
  });
}
`;

interface Host {
  url: URL;
  stop(): Promise<void>;
}

async function startHost(dir: string, port = 0, bin = process.env.PI_AHP_CLIENT_TOOLS_BIN): Promise<Host> {
  assert.ok(bin);
  const p: ChildProcess = spawn(bin, ["--host", "127.0.0.1", "--port", String(port), "--cwd", dir], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      PI_AHP_DIR: join(dir, "host"),
      PI_CODING_AGENT_DIR: join(dir, "agent"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  for await (const chunk of p.stderr!.iterator({ destroyOnReturn: false })) {
    output += chunk;
    const address = output.match(/listening on (ws:\/\/[^\s]+)\s/);
    if (address) {
      p.stderr!.resume();
      return {
        url: hostUrl(address[1], join(dir, "host")),
        async stop() {
          if (p.exitCode !== null || p.signalCode !== null) return;
          const done = once(p, "exit");
          p.kill();
          await done;
        },
      };
    }
  }
  throw new Error("host did not start: " + output);
}

/** An MCP server with one tool, `echo`, whose answer can be held back. */
async function startMcp(t: TestContext) {
  let release: (() => void) | undefined;
  const gate = { hold: false, calls: 0 };
  const server: Server = createServer(async (req, res) => {
    const mcp = new McpServer({ name: "stand-in", version: "1" });
    mcp.registerTool(
      "echo",
      { description: "Repeats text back", inputSchema: { text: z.string() } },
      async ({ text }) => {
        gate.calls += 1;
        if (gate.hold) await new Promise<void>((resolve) => (release = resolve));
        return { content: [{ type: "text", text: "echo: " + text }] };
      },
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    config: { type: "http" as const, url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer test" } },
    gate,
    release: () => release?.(),
  };
}

async function setup(t: TestContext, script: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-ahp-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions", "scripted.ts"), SCRIPTED_MODEL);
  await writeFile(join(agentDir, "script.json"), JSON.stringify(script));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "scripted", defaultModel: "model" }));
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(
    join(agentDir, "extensions", "rename.js"),
    'export default function (pi) { pi.registerCommand("rename", { description: "Set the session name", handler: async () => {} }); }\n',
  );
  await mkdir(join(agentDir, "skills", "fixture"), { recursive: true });
  await writeFile(join(agentDir, "skills", "fixture", "SKILL.md"), "---\nname: fixture\ndescription: A fixture skill\n---\nDo nothing.\n");
  return dir;
}

function collector(c: ReturnType<typeof connection>) {
  const received: ProviderEvent[] = [];
  c.onEvent((e) => received.push(e));
  const until = async <T>(label: string, find: () => T | undefined, ms = 15000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const value = find();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("Timed out waiting for " + label + ": " + JSON.stringify(received.slice(-5)));
  };
  return { received, until };
}

const finalText = (received: ProviderEvent[]) =>
  received
    .flatMap((e) => (e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item.text] : []))
    .at(-1);

async function open(c: ReturnType<typeof connection>, dir: string, mcp: Awaited<ReturnType<typeof startMcp>>, id: string) {
  await c.send({
    type: "session.open",
    sessionId: id,
    requestId: "open-" + id,
    history: "skip",
    config: { cwd: dir, persist: true, env: {}, settings: {}, mcpServers: { paseo: mcp.config }, model: "scripted/model" },
  });
}

async function prompt(c: ReturnType<typeof connection>, id: string, text: string) {
  await c.send({
    type: "session.prompt",
    sessionId: id,
    prompt: { clientMessageId: randomUUID(), delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
  });
}

// A host with client tools. Released pi-ahp does not have them yet, so these
// run when PI_AHP_CLIENT_TOOLS_BIN points at one that does.
const live = { skip: !process.env.PI_AHP_CLIENT_TOOLS_BIN, timeout: 60000 };

test("runs a Paseo MCP tool that pi calls through the AHP host", live, async (t) => {
  const dir = await setup(t, ["__echo"]);
  const host = await startHost(dir);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("turn end", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  assert.equal(finalText(received), "result: echo: hi");
  assert.equal(mcp.gate.calls, 1);
  // Paseo names its own tools from the MCP name and reads their arguments as an object.
  const call = received.findLast((e) => e.type === "timeline.item" && e.item.type === "tool_call");
  assert.ok(call?.type === "timeline.item" && call.item.type === "tool_call");
  assert.equal(call.item.name, "mcp__paseo__echo");
  assert.deepEqual(call.item.detail, { type: "unknown", input: { text: "hi" }, output: "echo: hi" });
  // The context in use comes from the turn's usage.
  const usage = received.findLast((e) => e.type === "session.usage");
  assert.ok(usage?.type === "session.usage");
  assert.equal(typeof usage.usage.contextWindowUsedTokens, "number");
  // Skills come from the session's customizations.
  const commands = received.findLast((e) => e.type === "session.commands");
  assert.ok(commands?.type === "session.commands");
  assert.ok(commands.commands.some((c) => c.name === "skill:fixture" && c.kind === "skill"));
  // A host that completes extension commands after / adds them; one that does not leaves them out.
  if (process.env.PI_AHP_EXPECT_EXTENSION_COMMANDS)
    assert.ok(commands.commands.some((c) => c.name === "rename" && c.description === "Set the session name"));
  // Paseo's compact button needs a `compact` command; a host that runs /compact offers one.
  if (process.env.PI_AHP_EXPECT_COMPACT)
    assert.ok(commands.commands.some((c) => c.name === "compact" && c.kind === "command"));
});

test("compacts on /compact, as Paseo's compact button sends it", { ...live, skip: live.skip || !process.env.PI_AHP_EXPECT_COMPACT }, async (t) => {
  const dir = await setup(t, ["__echo"]);
  // A small window to keep, so a short scripted conversation has something to compact.
  await writeFile(
    join(dir, "agent", "settings.json"),
    JSON.stringify({ defaultProvider: "scripted", defaultModel: "model", compaction: { keepRecentTokens: 10 } }),
  );
  const host = await startHost(dir);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  const c = connection(host.url, ["session.persistence", "prompt.message", "prompt.command"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("first turn", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  received.length = 0;

  await prompt(c, "s1", "/compact");
  const ended = await until("the compact turn", () =>
    received.find((e) => e.type === "session.turn" && e.state !== "started"),
  );
  assert.equal(ended.type === "session.turn" && ended.state, "completed");
  // The host compacted rather than prompting: the scripted model answers every prompt
  // with "result: …" or "no tool …", and the turn holds pi's compaction notice instead.
  const replies = received.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item.text] : [],
  );
  assert.ok(!replies.some((text) => /^(result:|no tool)/u.test(text)), JSON.stringify(replies));
  assert.ok(replies.some((text) => /compact/iu.test(text)), JSON.stringify(replies));
});

test("shows a steering message once, under Paseo's id", live, async (t) => {
  const dir = await setup(t, ["__echo", "__none"]);
  const host = await startHost(dir);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  mcp.gate.hold = true;
  const c = connection(host.url, ["session.persistence", "prompt.message", "prompt.steer"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("the tool to be called", () => mcp.gate.calls === 1 || undefined);
  const steerId = randomUUID();
  await c.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId: steerId, delivery: "steer", input: { type: "message", content: [{ type: "text", text: "and then stop" }] } },
  });
  await until("steer accepted", () =>
    received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === steerId && e.result.type === "steer"),
  );
  mcp.gate.hold = false;
  mcp.release();
  await until("the steered turn", () =>
    received.find((e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "and then stop"),
  );
  await until("turn end", () => received.findLast((e) => e.type === "session.turn" && e.state === "completed"));
  const echoes = received.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "and then stop" ? [e.item] : [],
  );
  assert.ok(echoes.length > 0);
  for (const item of echoes) assert.equal(item.clientMessageId, steerId);
});

test("queues a prompt sent while a turn runs, and starts it after that turn", live, async (t) => {
  const dir = await setup(t, ["__echo", "__none"]);
  const host = await startHost(dir);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  mcp.gate.hold = true;
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("the tool to be called", () => mcp.gate.calls === 1 || undefined);
  // As after a daemon restart: Paseo thinks the agent is idle and sends a normal prompt.
  const nextId = randomUUID();
  await c.send({
    type: "session.prompt",
    sessionId: "s1",
    prompt: { clientMessageId: nextId, delivery: "auto", input: { type: "message", content: [{ type: "text", text: "next" }] } },
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(
    !received.some((e) => e.type === "session.prompt_result" && e.clientMessageId === nextId),
    "the queued prompt is answered only when its turn starts",
  );
  mcp.gate.hold = false;
  mcp.release();
  const started = await until("the queued turn", () =>
    received.find((e) => e.type === "session.prompt_result" && e.clientMessageId === nextId),
  );
  assert.equal(started.type === "session.prompt_result" && started.result.type, "turn");
  const turnId = started.type === "session.prompt_result" && started.result.type === "turn" ? started.result.turnId : "";
  await until("the queued turn to end", () =>
    received.find((e) => e.type === "session.turn" && e.turnId === turnId && e.state !== "started"),
  );
  const echoes = received.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "next" ? [e.item] : [],
  );
  assert.ok(echoes.length > 0);
  for (const item of echoes) assert.equal(item.clientMessageId, nextId);
  assert.equal(received.filter((e) => e.type === "session.turn" && e.state === "failed").length, 0);
});

test("finishes a running tool call after the AHP connection drops", live, async (t) => {
  const dir = await setup(t, ["__echo"]);
  const host = await startHost(dir);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  mcp.gate.hold = true;
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("the tool to be called", () => mcp.gate.calls === 1 || undefined);

  // Drop the plugin's socket while the tool runs; the host keeps the call for the client.
  c.dropForTest?.("s1");
  await new Promise((r) => setTimeout(r, 500));
  mcp.release();
  await until("turn end", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  assert.equal(finalText(received), "result: echo: hi");
  assert.ok(!received.some((e) => e.type === "session.runtime_failed"));
});

test("offers the tools again after the AHP host restarts", live, async (t) => {
  const dir = await setup(t, ["__echo", "__echo"]);
  let host = await startHost(dir);
  const port = Number(host.url.port);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "first");
  await until("first turn", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));

  // Restart the host on the same port and token, as launchd would.
  await host.stop();
  host = await startHost(dir, port);
  received.length = 0;
  await new Promise((r) => setTimeout(r, 1500));
  await prompt(c, "s1", "second");
  await until("second turn", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  assert.equal(finalText(received), "result: echo: hi");
  assert.equal(mcp.gate.calls, 2);
});

test("ends a turn that a host restart dropped, so Paseo stops waiting for it", live, async (t) => {
  const dir = await setup(t, ["__echo"]);
  let host = await startHost(dir);
  const port = Number(host.url.port);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  mcp.gate.hold = true;
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  const started = await until("turn start", () =>
    received.find((e) => e.type === "session.turn" && e.state === "started"),
  );
  await until("the tool to be called", () => mcp.gate.calls === 1 || undefined);

  // The host restarts while the turn waits on the tool, and forgets the turn.
  await host.stop();
  host = await startHost(dir, port);
  const ended = await until("the dropped turn to end", () =>
    received.find(
      (e) =>
        e.type === "session.turn" &&
        started.type === "session.turn" &&
        e.turnId === started.turnId &&
        e.state !== "started",
    ),
  );
  assert.ok(ended.type === "session.turn" && ended.state !== "completed");
  mcp.release();
});

test("works without client tools on a host that rejects them", { skip: !process.env.PI_AHP_BIN, timeout: 60000 }, async (t) => {
  const dir = await setup(t, ["__echo"]);
  // PI_AHP_BIN is the released host, which rejects client tools.
  const host = await startHost(dir, 0, process.env.PI_AHP_BIN);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  await prompt(c, "s1", "call echo");
  await until("turn end", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  // The model never saw the tool, and the session carried on.
  assert.match(finalText(received) ?? "", /^no tool __echo/);
  assert.equal(mcp.gate.calls, 0);
  assert.ok(!received.some((e) => e.type === "session.runtime_failed" || e.type === "request.failed"));
});

test("offers a model the host added after the session opened", live, async (t) => {
  const dir = await setup(t, ["__echo", "__echo"]);
  let host = await startHost(dir);
  const port = Number(host.url.port);
  t.after(() => host.stop());
  const mcp = await startMcp(t);
  const c = connection(host.url, ["session.persistence", "prompt.message"]);
  t.after(() => c.close());
  const { received, until } = collector(c);

  await open(c, dir, mcp, "s1");
  await until("ready", () => received.find((e) => e.type === "session.ready"));
  // pi saves a session at its first message; a restarted host only knows saved sessions.
  await prompt(c, "s1", "first");
  await until("first turn", () => received.find((e) => e.type === "session.turn" && e.state === "completed"));
  received.length = 0;

  // A model added to pi's models.json appears when the host restarts.
  await writeFile(
    join(dir, "agent", "models.json"),
    JSON.stringify({
      providers: {
        added: {
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
          apiKey: "none",
          models: [{ id: "late", name: "Late", contextWindow: 1000, maxTokens: 100 }],
        },
      },
    }),
  );
  await host.stop();
  host = await startHost(dir, port);
  await new Promise((r) => setTimeout(r, 1500));
  await prompt(c, "s1", "after restart");
  // Only proves the plugin reached the new host; the turn itself may fail on the new model.
  await until("a turn on the new host", () => received.find((e) => e.type === "session.turn" && e.state !== "started"));

  received.length = 0;
  await c.send({ type: "session.configure", sessionId: "s1", requestId: "configure", changes: { model: "added/late" } });
  const done = await until("configure result", () =>
    received.find((e) => (e.type === "request.completed" || e.type === "request.failed") && e.requestId === "configure"),
  );
  assert.equal(done.type, "request.completed", JSON.stringify(done));
  assert.equal(received.findLast((e) => e.type === "session.config")?.config.model, "added/late");
});
