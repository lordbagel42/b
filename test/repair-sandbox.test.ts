import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { verify } from "../repair/sandbox.js";

const archive = Buffer.from("main");
const edits = { "agent/lib/example.ts": "new source", "agent/helper.ts": "helper" };
const path = "test/repair-example.test.ts";
const content = "frozen regression";

function fixture(t: TestContext, failure = "") {
  t.mock.property(process, "env", { VERCEL_TOKEN: "mock-token", VERCEL_TEAM_ID: "mock-team", VERCEL_PROJECT_ID: "mock-project" });
  const calls: unknown[] = [];
  let base = true;
  const create = t.mock.method(Sandbox, "create", async () => ({
    async writeFiles(files: unknown[]) {
      calls.push(files);
    },
    async updateNetworkPolicy(policy: string) {
      calls.push(policy);
      return failure === "isolation" ? "allow-all" : policy;
    },
    async runCommand(cmd: string, args: string[]) {
      if (cmd === "node") {
        calls.push(args.at(-1));
        if (args[0] === "repair/policy.mjs") return { exitCode: 0, stdout: async () => "automatic\n" };
        const red = base;
        base = false;
        const failed = red ? failure !== "already green" : failure === "candidate";
        const { default: report } = await import(args[3].slice("--test-reporter=".length));
        const error = { failureType: "testCodeFailure", cause: { code: failure === "loader" ? "ERR_MODULE_NOT_FOUND" : "ERR_ASSERTION" } };
        const events = [{ type: failed ? "test:fail" : "test:pass", data: { details: { type: "test", error } } }];
        events.push({ type: "test:pass", data: { details: { type: "test", error } } });
        let output = "";
        for await (const mark of report(events)) output += mark;
        return { exitCode: failed ? 1 : 0, stdout: async () => output };
      }
      calls.push([cmd, ...args].join(" "));
      if (failure === "install" && args.includes("--frozen-lockfile")) throw Error("private sdk output");
      return { exitCode: args[0] === failure ? 1 : 0 };
    },
    async stop() {
      calls.push("stop");
    },
  }));
  return { calls, create };
}

test("only trusted main is present during install; both runs use the frozen test offline", async (t) => {
  const { calls, create } = fixture(t);
  await verify(archive, edits, path, content);
  const options = create.mock.calls[0].arguments[0];
  assert.ok(options && "token" in options);
  assert.equal(options.token, "mock-token");
  assert.equal(options.teamId, "mock-team");
  assert.equal(options.projectId, "mock-project");
  assert.equal(options.persistent, false);
  assert.deepEqual(options.env, {
    PHOTON_PROJECT_ID: "ci-placeholder",
    PHOTON_API_KEY: "ci-placeholder",
    POSTGRES_URL: "postgres://ci:ci@127.0.0.1:5432/ci",
  });
  const frozen = { path, content };
  const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
  assert.deepEqual(calls, [
    [{ path: "/tmp/main.tar.gz", content: archive }],
    "tar -xzf /tmp/main.tar.gz --strip-components=1",
    "npm install --prefix /tmp/tools --no-audit --no-fund pnpm@12.0.0",
    `${pnpm} install --frozen-lockfile`,
    "deny-all",
    [{ path: "/tmp/factory-edits.json", content: JSON.stringify(edits) }],
    "repair/policy.mjs",
    `test ! -e ${path}`,
    [frozen],
    path,
    [{ path: "agent/lib/example.ts", content: "new source" }, { path: "agent/helper.ts", content: "helper" }, frozen],
    path,
    `${pnpm} typecheck`,
    `${pnpm} test`,
    "stop",
  ]);
});

for (const [failure, stage] of Object.entries({
  install: "install",
  isolation: "isolation",
  "already green": "base regression",
  loader: "base regression",
  candidate: "candidate regression",
  typecheck: "typecheck",
  test: "tests",
})) {
  test(`rejects ${failure} with only a stage error and stops`, async (t) => {
    const { calls } = fixture(t, failure);
    await assert.rejects(verify(archive, edits, path, content), { message: `repair sandbox failed: ${stage}` });
    assert.equal(calls.at(-1), "stop");
    if (["install", "isolation"].includes(stage)) assert.ok(!JSON.stringify(calls).includes(content));
    if (stage === "base regression") assert.ok(!calls.includes("/tmp/tools/node_modules/.bin/pnpm typecheck"));
  });
}

test("rejects replacing the regression test even via traversal", async (t) => {
  const { create } = fixture(t);
  for (const file of [path, `agent/../${path}`])
    await assert.rejects(verify(archive, { [file]: "changed" }, path, content), /invalid repair paths/);
  assert.equal(create.mock.callCount(), 0);
});
