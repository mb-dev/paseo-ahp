import test from "node:test";
import assert from "node:assert/strict";
import { createSessionConfig } from "../server/session-placement.ts";

test("sends the sandbox, rule set and who the session is", () => {
  assert.deepEqual(
    createSessionConfig({
      env: { PASEO_AGENT_ID: "a1", PASEO_WORKSPACE_ID: "w1", PATH: "/bin" },
      providerOptions: { sandbox: "work", toolPolicy: "review", other: true },
      title: "  Reviewer ",
    }),
    {
      sandbox: "work",
      toolPolicy: "review",
      context: { paseoAgentId: "a1", paseoWorkspaceId: "w1", paseoAgentTitle: "Reviewer" },
    },
  );
});

test("sends nothing for an agent with no placement or identity", () => {
  assert.equal(createSessionConfig({ env: {}, providerOptions: { sandbox: "" } }), undefined);
});

test("refuses a placement option that is not a name", () => {
  assert.throws(
    () => createSessionConfig({ env: {}, providerOptions: { sandbox: { name: "work" } } }),
    /sandbox option must be a name/,
  );
});
