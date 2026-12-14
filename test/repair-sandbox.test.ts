import assert from "node:assert/strict";
import { test } from "node:test";
import { verify, type RepairDaytona } from "../repair/sandbox.js";

const archive = Buffer.from("main");
const edits = { "agent/lib/example.ts": "new source", "agent/helper.ts": "helper" };
const path = "test/repair-example.test.ts";
const content = "frozen regression";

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
        if (failure === "install" && cmd.includes("--frozen-lockfile")) throw Error("private sdk output");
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

test("only trusted main is present during install; both runs use the frozen test offline", async () => {
  const { calls, created, client } = fixture();
  await verify(archive, edits, path, content, client);
  const [options] = created;
  assert.equal(options.ephemeral, true);
  // npm's registry is the only host install can reach, and nothing is reachable once edits arrive.
  assert.equal(options.domainAllowList, "registry.npmjs.org");
  assert.deepEqual(options.envVars, {
    PHOTON_PROJECT_ID: "ci-placeholder",
    PHOTON_API_KEY: "ci-placeholder",
    POSTGRES_URL: "postgres://ci:ci@127.0.0.1:5432/ci",
  });
  const pnpm = "/tmp/tools/node_modules/.bin/pnpm";
  assert.deepEqual(calls, [
    ["upload", "/tmp/main.tar.gz", "main"],
    "tar -xzf /tmp/main.tar.gz --strip-components=1",
    "npm install --prefix /tmp/tools --no-audit --no-fund pnpm@12.0.0",
    `${pnpm} install --frozen-lockfile`,
    { networkBlockAll: true },
    "probe",
    ["upload", "/tmp/factory-edits.json", JSON.stringify(edits)],
    "repair/policy.mjs",
    `test ! -e '${path}'`,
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
    await assert.rejects(verify(archive, edits, path, content, client), { message: `repair sandbox failed: ${stage}` });
    assert.equal(calls.at(-1), "delete");
    if (["install", "isolation"].includes(stage)) assert.ok(!JSON.stringify(calls).includes(content));
    if (stage === "base regression") assert.ok(!calls.includes("/tmp/tools/node_modules/.bin/pnpm typecheck"));
  });
}

test("rejects replacing the regression test even via traversal", async () => {
  const { created, client } = fixture();
  for (const file of [path, `agent/../${path}`])
    await assert.rejects(verify(archive, { [file]: "changed" }, path, content, client), /invalid repair paths/);
  assert.equal(created.length, 0);
});
