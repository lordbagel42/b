import assert from "node:assert/strict";
import { test } from "node:test";
import { verify, type RepairDaytona } from "../repair/sandbox.js";

const archive = Buffer.from("main");
const path = "test/example.test.ts";
const content = "regression";
const edits = { "agent/lib/example.ts": "new source", "agent/helper.ts": "helper", [path]: content };

function fixture(failure = "") {
  const calls: unknown[] = [];
  const created: Record<string, unknown>[] = [];
  let base = true;
  let blocked = false;
  const sandbox = {
    process: {
      async executeCommand(command: string) {
        const cmd = command.replace(/ 2>\/dev\/null$/, "");
        if (cmd.startsWith("mkdir -p ")) return { exitCode: 0, result: "" };
        if (cmd.startsWith("timeout 20 node -e")) {
          calls.push("probe");
          return { exitCode: blocked && failure !== "isolation" ? 1 : 0, result: "" };
        }
        if (cmd === "node repair/policy.mjs") {
          calls.push("repair/policy.mjs");
          return { exitCode: 0, result: "automatic\n" };
        }
        if (cmd.startsWith("node --import tsx --test ")) {
          const [, reporterArg, file] = cmd.match(/^node --import tsx --test '([^']+)' '([^']+)'$/)!;
          calls.push(file);
          const red = base;
          base = false;
          const failed = red ? failure !== "already green" : failure === "candidate";
          const { default: report } = await import(reporterArg.slice("--test-reporter=".length));
          const error = {
            failureType: "testCodeFailure",
            cause: { code: failure === "loader" ? "ERR_MODULE_NOT_FOUND" : "ERR_ASSERTION" },
          };
          const events = [{ type: failed ? "test:fail" : "test:pass", data: { details: { type: "test", error } } }];
          events.push({ type: "test:pass", data: { details: { type: "test", error } } });
          let output = "";
          for await (const mark of report(events)) output += mark;
          return { exitCode: failed ? 1 : 0, result: output };
        }
        calls.push(cmd);
        if (failure === "install" && cmd.includes("--frozen-lockfile")) return { exitCode: 1, result: "install log" };
        const word = cmd.split(" ").at(-1);
        return { exitCode: word === failure || cmd.endsWith(` ${failure}`) ? 1 : 0, result: "" };
      },
    },
    fs: {
      async uploadFile(file: Buffer, remotePath: string) {
        calls.push(["upload", remotePath, file.toString()]);
      },
    },
    async updateNetworkSettings(settings: { networkBlockAll: boolean }) {
      calls.push(settings);
      blocked = settings.networkBlockAll;
    },
    async delete() {
      calls.push("delete");
    },
  };
  const client: RepairDaytona = {
    async create(params) {
      created.push(params);
      return sandbox;
    },
  };
  return { calls, created, client: async () => client };
}

test("only trusted main is present during install; the regression runs offline on both versions", async () => {
  const { calls, created, client } = fixture();
  await verify(archive, edits, [path], client);
  const [options] = created;
  assert.equal(options.ephemeral, true);
  // Install reaches only npm and the gateway's model catalog, and nothing is reachable once edits arrive.
  assert.equal(options.domainAllowList, "registry.npmjs.org,ai-gateway.vercel.sh");
  assert.deepEqual(options.envVars, {
    PHOTON_PROJECT_ID: "ci-placeholder",
    PHOTON_API_KEY: "ci-placeholder",
    POSTGRES_URL: "postgres://ci:ci@127.0.0.1:5432/ci",
  });
  const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
  const steps = calls.map((c) => (typeof c === "string" && c.includes("/v1/models/catalog") ? "catalog" : c));
  assert.deepEqual(steps, [
    ["upload", "/tmp/main.tar.gz", "main"],
    "tar -xzf /tmp/main.tar.gz --strip-components=1",
    "npm install --prefix /tmp/tools --no-audit --no-fund pnpm@12.0.0",
    `${pnpm} install --frozen-lockfile`,
    "catalog",
    { networkBlockAll: true },
    "probe",
    ["upload", "/tmp/factory-edits.json", JSON.stringify({ "agent/lib/example.ts": "new source", "agent/helper.ts": "helper" })],
    "repair/policy.mjs",
    ["upload", `/work/${path}`, content],
    path,
    ["upload", "/work/agent/lib/example.ts", "new source"],
    ["upload", "/work/agent/helper.ts", "helper"],
    ["upload", `/work/${path}`, content],
    path,
    `${pnpm} typecheck`,
    `${pnpm} test`,
    `${pnpm} build`,
    "delete",
  ]);
});

test("dependency changes install before isolation, and deletions apply offline with the candidate", async () => {
  const { calls, client } = fixture();
  const lock = "lockfile: changed";
  await verify(archive, { "pnpm-lock.yaml": lock, "repair/factory.ts": "x", "agent/old.ts": null }, [], client);
  const install = calls.indexOf("/tmp/tools/node_modules/.bin/pnpm install --frozen-lockfile");
  assert.deepEqual(calls[install - 1], ["upload", "/work/pnpm-lock.yaml", lock]);
  const isolated = calls.findIndex((c) => JSON.stringify(c) === JSON.stringify({ networkBlockAll: true }));
  assert.ok(calls.indexOf("rm -f -- 'agent/old.ts'") > isolated);
});

test("a test-only change is never automatic", async () => {
  const { client } = fixture();
  assert.equal(await verify(archive, { [path]: content }, [path], client), false);
});

test("policy sees only the application change, not the regression tests that prove it", async () => {
  const { calls, client } = fixture();
  await verify(archive, edits, [path], client);
  const policy = calls.find((c) => Array.isArray(c) && c[1] === "/tmp/factory-edits.json") as string[];
  assert.deepEqual(Object.keys(JSON.parse(policy[2])), ["agent/lib/example.ts", "agent/helper.ts"]);
});

for (const [failure, stage] of Object.entries({
  install: "install",
  isolation: "isolation",
  "already green": "base regression",
  loader: "base regression",
  candidate: "candidate regression",
  typecheck: "typecheck",
  test: "tests",
  build: "build",
})) {
  test(`rejects ${failure} with only a stage error and deletes the sandbox`, async () => {
    const { calls, client } = fixture(failure);
    await assert.rejects(verify(archive, edits, [path], client), { message: `repair sandbox failed: ${stage}` });
    assert.equal(calls.at(-1), "delete");
    if (["install", "isolation"].includes(stage)) assert.ok(!JSON.stringify(calls).includes("new source"));
    if (stage === "base regression") assert.ok(!calls.includes("/tmp/tools/node_modules/.bin/pnpm typecheck"));
  });
}

test("rejects traversal and regression tests the change doesn't include", async () => {
  const { created, client } = fixture();
  for (const bad of ["agent/../x.ts", ".git/config", "node_modules/x/index.js"])
    await assert.rejects(verify(archive, { [bad]: "changed" }, [], client), /invalid repair paths/);
  await assert.rejects(verify(archive, { "agent/x.ts": "changed" }, ["test/other.test.ts"], client), /invalid repair paths/);
  assert.equal(created.length, 0);
});
