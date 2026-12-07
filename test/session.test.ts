import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  parseProviderEvent,
  type ProviderEvent,
} from "@getpaseo/plugin/server/provider";
import { connection } from "../server/connection.ts";

test("rejects a handle from a different host before connecting", async () => {
  const c = connection(new URL("ws://127.0.0.1:1"), []);
  const events: ProviderEvent[] = [];
  c.onEvent((e) => events.push(e));
  await c.send({
    type: "session.open",
    requestId: "1",
    sessionId: "local",
    history: "replay",
    config: {
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
      cwd: "/tmp",
    },
    persistence: {
      version: 1,
      data: { host: "ws://other/", resource: "ahp-session:/example" },
    },
  });
  assert.equal(events[0].type, "request.failed");
  assert.match(events[0].error.message, /handle/);
  await c.close();
});

test(
  "discovers a named Pi transcript and resumes its history twice",
  { skip: !process.env.PI_AHP_BIN, timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-ahp-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const agentDir = join(dir, "agent");
    const native = join(agentDir, "sessions", "--fixture--");
    await mkdir(native, { recursive: true });
    const extensions = join(agentDir, "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(
      join(extensions, "discovery.ts"),
      `export default function(pi) {
      pi.registerCommand("fixture-confirm", {description:"Ask for an explicit decision",handler:async (_args,ctx)=>{
        const answer=await ctx.ui.confirm("Fixture approval","Continue this test?");
        const fs=await import("node:fs/promises");
        await fs.writeFile(${JSON.stringify(
          join(dir, "decision"),
        )},String(answer));
      }});
    }`,
    );
    const id = randomUUID(),
      timestamp = new Date().toISOString();
    const entries = [
      { type: "session", version: 3, id, timestamp, cwd: dir },
      {
        type: "message",
        id: "aa123456",
        parentId: null,
        timestamp,
        message: {
          role: "user",
          content: [{ type: "text", text: "fixture history" }],
          timestamp: Date.now(),
        },
      },
      {
        type: "session_info",
        id: "bb123456",
        parentId: "aa123456",
        timestamp,
        name: "3d-printing",
      },
    ];
    await writeFile(
      join(native, id + ".jsonl"),
      entries.map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    assert.ok(process.env.PI_AHP_BIN);
    const p = spawn(
      process.env.PI_AHP_BIN,
      ["--host", "127.0.0.1", "--port", "0", "--cwd", dir],
      {
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          OPENAI_API_KEY: "unused-fixture-key",
          PI_AHP_DIR: join(dir, "host"),
          PI_CODING_AGENT_DIR: agentDir,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    t.after(async () => {
      if (p.exitCode === null && p.signalCode === null) {
        const done = once(p, "exit");
        p.kill();
        await done;
      }
    });
    let output = "",
      url;
    for await (const chunk of p.stderr.iterator({ destroyOnReturn: false })) {
      output += chunk;
      const address = output.match(/listening on (ws:\/\/[^\s]+)\s/);
      if (address) {
        url = new URL(address[1]);
        break;
      }
    }
    assert.ok(url, "host did not start");
    const c = connection(url, [
      "permission",
      "prompt.command",
      "session.configure",
      "session.rename",
      "session.persistence",
      "session.list",
      "prompt.message",
    ]);
    t.after(() => c.close());
    const received: ProviderEvent[] = [];
    c.onEvent((e) => {
      assert.ok(parseProviderEvent(e), e.type);
      received.push(e);
    });
    async function discover() {
      await c.send({ type: "sessions", requestId: "list", cwd: dir });
      const event = received.at(-1);
      assert.ok(event?.type === "sessions");
      return event.sessions;
    }
    await c.send({ type: "catalog", requestId: "catalog" });
    const catalog = received.at(-1);
    assert.ok(catalog?.type === "catalog");
    const model = catalog.catalog.models.find((m) =>
      m.id.startsWith("openai/"),
    );
    assert.ok(model, "Expected an advertised model for the fixture credential");
    const rows = await discover();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "3d-printing");
    assert.ok(JSON.stringify(rows[0].persistence.data).includes(id));
    assert.ok(!JSON.stringify(rows).includes("?token="));
    for (const sessionId of ["first", "second"]) {
      received.length = 0;
      await c.send({
        type: "session.open",
        sessionId,
        requestId: "open",
        history: "replay",
        config: {
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          title: "stale Paseo title",
          cwd: dir,
        },
        persistence: rows[0].persistence,
      });
      assert.equal(received.at(-1)?.type, "session.ready");
      assert.equal(received[0].type, "session.opened");
      assert.equal(received[0].title, "3d-printing");
      assert.equal(
        JSON.stringify(received[0].persistence),
        JSON.stringify(rows[0].persistence),
      );
      assert.ok(
        received.some(
          (e) =>
            e.type === "timeline.item" &&
            e.item.type === "user_message" &&
            e.item.text === "fixture history",
        ),
      );
      const config = received.find((e) => e.type === "session.config");
      assert.ok(config?.config.models.some((m) => m.id === model.id));
      await c.send({
        type: "session.configure",
        sessionId,
        requestId: "configure",
        changes: { model: model.id },
      });
      assert.equal(received.at(-1)?.type, "request.completed");
      assert.equal(
        received.findLast((e) => e.type === "session.config")?.config.model,
        model.id,
      );
      const commands = received.find((e) => e.type === "session.commands");
      if (process.env.PI_AHP_EXPECT_DISCOVERY) {
        assert.ok(commands?.commands.some((c) => c.name === "fixture-confirm"));
        assert.ok(
          received.some(
            (e) => e.type === "session.usage" && e.usage.contextWindowMaxTokens,
          ),
        );
        if (sessionId === "second") {
          const until = async <T>(find: () => T | undefined) => {
            for (let n = 0; n < 100; n++) {
              const v = find();
              if (v) return v;
              await new Promise((r) => setTimeout(r, 30));
            }
            throw new Error("Timed out waiting for host event");
          };
          for (const behavior of ["deny", "allow"] as const) {
            received.length = 0;
            await c.send({
              type: "session.prompt",
              sessionId,
              prompt: {
                clientMessageId: randomUUID(),
                delivery: "auto",
                input: {
                  type: "command",
                  name: "fixture-confirm",
                  arguments: "",
                },
              },
            });
            const permission = await until(() =>
              received.find((e) => e.type === "session.permission"),
            );
            await c.send({
              type: "session.permission",
              sessionId,
              permissionId: permission.request.id,
              response: { behavior },
            });
            await until(() =>
              received.find(
                (e) => e.type === "session.turn" && e.state === "completed",
              ),
            );
            assert.equal(
              await readFile(join(dir, "decision"), "utf8"),
              String(behavior === "allow"),
            );
          }
        }
      }
      await c.send({ type: "session.close", sessionId, requestId: "close" });
    }
    assert.deepEqual(
      (await discover()).map((s) => s.persistence),
      rows.map((s) => s.persistence),
    );
    received.length = 0;
    await c.send({
      type: "session.open",
      sessionId: "new",
      requestId: "create",
      history: "skip",
      config: {
        cwd: dir,
        title: "initial title",
        persist: true,
        env: {},
        settings: {},
        mcpServers: {},
      },
    });
    const opened = received.find((e) => e.type === "session.opened");
    assert.ok(opened?.persistence, JSON.stringify(received));
    assert.equal(opened.title, "initial title");
    await c.send({
      type: "session.close",
      sessionId: "new",
      requestId: "close-new",
    });
    await c.send({
      type: "session.rename",
      requestId: "rename",
      persistence: opened.persistence,
      title: "new title",
    });
    assert.equal(
      received.at(-1)?.type,
      "request.completed",
      JSON.stringify(received.at(-1)),
    );
    const after = await discover();
    assert.equal(after.length, 2);
    assert.deepEqual(
      after.find((s) => s.title === "new title")?.persistence,
      opened.persistence,
    );
  },
);
