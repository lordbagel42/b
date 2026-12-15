import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { poll, type WorkspaceClient } from "../repair/workspace.js";

// A workspace whose commands run on this machine, so poll's shell meets a real process and a real /proc.
function local(home: string): () => Promise<WorkspaceClient> {
  const ws = {
    state: "started",
    getUserHomeDir: async () => home,
    start: async () => {},
    delete: async () => {},
    process: {
      async executeCommand(command: string) {
        try {
          return { exitCode: 0, result: execSync(command, { shell: "/bin/bash", encoding: "utf8", env: { ...process.env, HOME: home } }) };
        } catch (error) {
          return { exitCode: (error as { status?: number }).status ?? 1, result: "" };
        }
      },
      createSession: async () => {},
      executeSessionCommand: async () => ({ cmdId: "" }),
    },
    fs: { uploadFile: async () => {}, downloadFile: async (path: string) => readFileSync(path) },
  };
  return async () => ({ create: async () => ws, get: async () => ws });
}

test("poll sees a live fx run as running, and as interrupted once it's gone", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "factory-"));
  execSync(`mkdir -p ${home}/factory`);
  const run = spawn("sleep", ["30"]);
  t.after(() => run.kill());
  writeFileSync(`${home}/factory/pid`, String(run.pid));
  writeFileSync(`${home}/factory/boot`, readFileSync("/proc/sys/kernel/random/boot_id"));
  assert.deepEqual(await poll("r_0000000000", local(home)), { state: "running" });
  run.kill();
  await new Promise((resolve) => run.once("exit", resolve));
  assert.deepEqual(await poll("r_0000000000", local(home)), { state: "interrupted" });
});
