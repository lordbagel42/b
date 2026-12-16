// The Daytona sandbox provider against a fake Daytona: one sandbox per session, a template snapshot
// built in prepare, and a shell that answers the way a real one would.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  daytonaEnvironment,
  type DaytonaClient,
  type DaytonaSandboxHandle,
  type DaytonaSandboxOptions,
} from "../agent/lib/workers/daytona-sandbox.ts";

const notFound = () => Object.assign(new Error("Not found"), { status: 404 });

function fakeSandbox(sandboxName: string) {
  const files = new Map<string, Buffer>();
  const sessions = new Map<string, { command: string }>();
  const control = { state: "started", exitCode: 0, hang: false, streamStalls: false, stdout: "OUT\n", stderr: "ERR\n" };
  const record = {
    commands: [] as string[],
    sessionCommands: [] as string[],
    uploads: [] as { path: string; data: string }[],
    snapshots: [] as string[],
    starts: 0,
    stops: 0,
    deletes: 0,
    sessionsStarted: 0,
    sessionsDeleted: 0,
  };
  const sandbox = {
    id: `id-${sandboxName}`,
    name: sandboxName,
    control,
    record,
    files,
    get state() {
      return control.state;
    },
    process: {
      async createSession(id: string) {
        record.sessionsStarted += 1;
        sessions.set(id, { command: "" });
      },
      async executeSessionCommand(id: string, req: { command: string }) {
        const session = sessions.get(id);
        if (!session) throw new Error(`no session ${id}`);
        session.command = req.command;
        record.sessionCommands.push(req.command);
        return { cmdId: "cmd-1" };
      },
      async getSessionCommand(id: string) {
        if (!sessions.has(id)) throw new Error(`no session ${id}`);
        return { exitCode: control.hang ? undefined : control.exitCode };
      },
      async getSessionCommandLogs(id: string, _cmd: string, onOut?: (chunk: string) => void, onErr?: (chunk: string) => void) {
        if (!sessions.has(id)) throw new Error(`no session ${id}`);
        if (onOut) {
          // Real Daytona can hold the stream open well past the command's end.
          if (control.streamStalls) return new Promise<void>(() => {});
          onOut(control.stdout);
          onErr?.(control.stderr);
          return;
        }
        return { stdout: control.stdout, stderr: control.stderr };
      },
      async executeCommand(command: string) {
        record.commands.push(command);
        return { exitCode: 0, result: "" };
      },
      async sendSessionCommandInput() {},
      async deleteSession(id: string) {
        record.sessionsDeleted += 1;
        sessions.delete(id);
      },
    },
    fs: {
      async uploadFile(src: string | Buffer, dst: string) {
        const data = Buffer.isBuffer(src) ? src.toString() : `file:${src}`;
        files.set(dst, Buffer.from(data));
        record.uploads.push({ path: dst, data });
      },
      async downloadFile(path: string) {
        const found = files.get(path);
        if (!found) throw notFound();
        return found;
      },
      async deleteFile(path: string) {
        if (!files.delete(path)) throw notFound();
      },
    },
    async start() {
      record.starts += 1;
      control.state = "started";
    },
    async stop() {
      record.stops += 1;
      control.state = "stopped";
    },
    async delete() {
      record.deletes += 1;
      control.state = "destroyed";
    },
    async refreshData() {},
    async createSnapshot(name: string) {
      record.snapshots.push(name);
      return { name };
    },
  };
  return sandbox;
}

type FakeSandbox = ReturnType<typeof fakeSandbox>;

function fakeDaytona() {
  const sandboxes = new Map<string, FakeSandbox>();
  const snapshots = new Set<string>();
  const created: Record<string, unknown>[] = [];
  const client = {
    sandboxes,
    snapshots,
    created,
    async create(params: Record<string, unknown>) {
      created.push(params);
      const name = String(params.name);
      const sandbox = fakeSandbox(name);
      sandboxes.set(name, sandbox);
      return sandbox as unknown as DaytonaSandboxHandle;
    },
    async get(name: string) {
      const sandbox = sandboxes.get(name);
      if (!sandbox) throw notFound();
      return sandbox as unknown as DaytonaSandboxHandle;
    },
    snapshot: {
      async get(name: string) {
        if (!snapshots.has(name)) throw notFound();
        return { name };
      },
      async delete(name: unknown) {
        snapshots.delete(String(name));
      },
    },
  };
  return client;
}

type FakeDaytona = ReturnType<typeof fakeDaytona>;

function provider(fake: FakeDaytona, options: DaytonaSandboxOptions = {}) {
  return daytonaEnvironment({ client: async () => fake as unknown as DaytonaClient, ...options });
}

const sessionContext = {
  session: { id: "session-1" },
  kind: "session",
  storagePath: "/tmp/eve",
  resolveProjectPath: (path: string) => path,
} as unknown as Parameters<ReturnType<typeof provider>["start"]>[0];

function prepareContext(key = "deadbeef", seen: Record<string, unknown>[] = []) {
  const populated: (string | undefined)[] = [];
  const logs: string[] = [];
  return {
    populated,
    logs,
    ctx: {
      isEmpty: false,
      storagePath: "/tmp/eve",
      log: (line: string) => void logs.push(line),
      populate: async (connection: { workspaceRoot?: string }) => void populated.push(connection.workspaceRoot),
      resolveProjectPath: (path: string) => path,
      resourcesDirectory: async () => undefined,
      templateKey: (payload: Record<string, unknown>) => {
        seen.push(payload);
        return key;
      },
    } as unknown as Parameters<ReturnType<typeof provider>["prepare"]>[0],
  };
}

const sessionName = (id: string) => `eve-${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

test("prepare builds one template snapshot from the image and seeds it", async () => {
  const fake = fakeDaytona();
  const { ctx, populated, logs } = prepareContext();
  const artifact = await provider(fake).prepare(ctx);

  assert.deepEqual(artifact, { snapshotId: "eve-tpl-deadbeef" });
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0].image, "node:22-bookworm");
  assert.equal(fake.created[0].ephemeral, true);
  assert.deepEqual(fake.created[0].resources, { cpu: 2, memory: 4, disk: 10 });
  // The workspace and skills go in before the snapshot is taken, so a session starts with them.
  assert.deepEqual(populated, ["/workspace"]);
  const build = fake.sandboxes.get(String(fake.created[0].name))!;
  assert.deepEqual(build.record.snapshots, ["eve-tpl-deadbeef"]);
  assert.equal(build.record.deletes, 1);
  assert.match(logs.join("\n"), /building Daytona template eve-tpl-deadbeef/);
});

test("the prepare key belongs to the template name, so a new browser rebuilds it", async () => {
  const seen: Record<string, unknown>[] = [];
  await provider(fakeDaytona(), { prepareKey: "agent-browser@0.45.0" }).prepare(prepareContext("deadbeef", seen).ctx);
  assert.equal(seen[0].prepare, "agent-browser@0.45.0");
  assert.equal(seen[0].provider, "daytona");
  assert.equal(seen[0].base, "node:22-bookworm");
});

test("prepare reuses a snapshot it already built", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { ctx, populated } = prepareContext();
  const artifact = await provider(fake).prepare(ctx);

  assert.deepEqual(artifact, { snapshotId: "eve-tpl-deadbeef" });
  assert.equal(fake.created.length, 0);
  assert.deepEqual(populated, []);
});

test("start creates one sandbox per session and hands back the same one again", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const env = provider(fake);
  const first = await env.start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });

  assert.deepEqual(first.state, { name: sessionName("session-1") });
  assert.equal(first.connection.workspaceRoot, "/workspace");
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0].snapshot, "eve-tpl-deadbeef");
  assert.deepEqual(fake.created[0].labels, { app: "b", eve: "session" });
  // A stopped sandbox keeps its files, so Daytona must never auto-delete it.
  assert.equal(fake.created[0].autoDeleteInterval, -1);
  // ...but its disk must not outlive the session by a week: archived frees the disk, keeps the files.
  assert.equal(fake.created[0].autoStopInterval, 60);
  assert.equal(fake.created[0].autoArchiveInterval, 12 * 60);

  const again = await env.start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  assert.deepEqual(again.state, first.state);
  assert.equal(fake.created.length, 1);
});

test("start refuses to invent a sandbox without a template", async () => {
  await assert.rejects(provider(fakeDaytona()).start(sessionContext, undefined, null), /no prepared Daytona template/);
});

test("resume throws SandboxSessionGoneError when the sandbox is gone", async () => {
  await assert.rejects(provider(fakeDaytona()).resume(sessionContext, null, { name: "eve-gone" }), /is gone/);
});

test("resume wakes a stopped sandbox", async () => {
  const fake = fakeDaytona();
  await fake.create({ name: "eve-1" });
  const sandbox = fake.sandboxes.get("eve-1")!;
  sandbox.control.state = "stopped";

  const connection = await provider(fake).resume(sessionContext, null, { name: "eve-1" });
  assert.equal(connection.workspaceRoot, "/workspace");
  assert.equal(sandbox.record.starts, 1);
  assert.equal(sandbox.state, "started");
});

test("resume brings back an archived sandbox and keeps its files", async () => {
  const fake = fakeDaytona();
  await fake.create({ name: "eve-1" });
  const sandbox = fake.sandboxes.get("eve-1")!;
  await sandbox.fs.uploadFile(Buffer.from("hello"), "/workspace/notes.md");
  // What Daytona does to a session nobody came back to within the archive interval.
  sandbox.control.state = "archived";

  const connection = await provider(fake).resume(sessionContext, null, { name: "eve-1" });
  assert.equal(sandbox.record.starts, 1);
  assert.equal(sandbox.state, "started");
  const notes = await connection.readFile({ path: "/workspace/notes.md" });
  assert.equal(new TextDecoder().decode(notes!), "hello");
});

test("spawn runs the command as a login shell in the workspace and reports its output", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;

  const process = await connection.spawn({ command: "echo hi", env: {}, workingDirectory: "/workspace" });
  assert.equal(await new Response(process.stdout).text(), "OUT\n");
  assert.equal(await new Response(process.stderr).text(), "ERR\n");
  assert.deepEqual(await process.wait(), { exitCode: 0 });

  // A child shell, never `exec`: replacing the session shell leaves real Daytona without an exit code.
  assert.deepEqual(sandbox.record.sessionCommands, ["cd '/workspace' && bash -lc 'echo hi'"]);
  // The session is what bounds the command's process tree, so it goes away with it.
  assert.equal(sandbox.record.sessionsDeleted, 1);
});

test("spawn finishes on the exit code even while the log stream is still open", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  fake.sandboxes.get(sessionName("session-1"))!.control.streamStalls = true;

  const process = await connection.spawn({ command: "echo hi", env: {}, workingDirectory: "/workspace" });
  // The output the stream never delivered still arrives, from the full logs, exactly once.
  assert.equal(await new Response(process.stdout).text(), "OUT\n");
  assert.equal(await new Response(process.stderr).text(), "ERR\n");
  assert.deepEqual(await process.wait(), { exitCode: 0 });
});

test("spawn reports a non-zero exit code", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  fake.sandboxes.get(sessionName("session-1"))!.control.exitCode = 7;

  const process = await connection.spawn({ command: "false", env: {}, workingDirectory: "/workspace" });
  assert.deepEqual(await process.wait(), { exitCode: 7 });
});

test("spawn passes per-call environment through a private file, never the command", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;

  const process = await connection.spawn({ command: "echo $GH_TOKEN", env: { GH_TOKEN: "it's secret" }, workingDirectory: "/workspace" });
  await process.wait();

  const upload = sandbox.record.uploads[0];
  assert.match(upload.path, /^\/tmp\/eve-env-/);
  assert.equal(upload.data, "export GH_TOKEN='it'\\''s secret'");
  const command = sandbox.record.sessionCommands[0];
  assert.ok(command.includes(`chmod 600 '${upload.path}'`));
  assert.ok(command.includes(`. '${upload.path}'`));
  assert.ok(command.includes(`rm -f '${upload.path}'`));
  assert.ok(!command.includes("secret"));
});

test("kill ends the session so the command's processes stop", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;
  // A command that never finishes, so wait() is still pending when kill lands.
  sandbox.control.hang = true;

  const process = await connection.spawn({ command: "sleep 1000", env: {}, workingDirectory: "/workspace" });
  await process.kill();
  assert.deepEqual(await process.wait(), { exitCode: 137 });
  assert.ok(sandbox.record.sessionsDeleted >= 1);
});

test("aborting the call's signal kills the command the same way", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;
  sandbox.control.hang = true;

  const abort = new AbortController();
  const process = await connection.spawn({ command: "sleep 1000", env: {}, workingDirectory: "/workspace", signal: abort.signal });
  abort.abort();
  assert.deepEqual(await process.wait(), { exitCode: 137 });
  assert.ok(sandbox.record.sessionsDeleted >= 1);
});

test("cleanup that Daytona refuses is reported, and a sandbox already gone is not a failure", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const env = provider(fake);
  await env.start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;
  const state = { name: sessionName("session-1") };

  sandbox.delete = async () => {
    throw Object.assign(new Error("quota service unavailable"), { status: 503 });
  };
  await assert.rejects(env.onSessionEnd(sessionContext, state), /quota service unavailable/);
  sandbox.delete = async () => {
    throw Object.assign(new Error("sandbox not found"), { status: 404 });
  };
  await env.onSessionEnd(sessionContext, state);
});

test("readFile answers null only for a missing path", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;
  sandbox.files.set("/workspace/notes.md", Buffer.from("hello"));

  assert.equal(new TextDecoder().decode((await connection.readFile({ path: "/workspace/notes.md" }))!), "hello");
  assert.equal(await connection.readFile({ path: "/workspace/missing.md" }), null);
});

test("writeFiles creates the parent directories and uploads every file", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;

  await connection.writeFiles({
    files: [
      { path: "/workspace/a/one.txt", content: new TextEncoder().encode("1") },
      { path: "/workspace/b/two.txt", content: new TextEncoder().encode("2") },
    ],
  });

  assert.deepEqual(
    sandbox.record.uploads.map((upload) => upload.path),
    ["/workspace/a/one.txt", "/workspace/b/two.txt"],
  );
  assert.ok(sandbox.record.commands.some((command) => command.startsWith("mkdir -p '/workspace/a' '/workspace/b'")));
});

test("removePath ignores a missing path only when forced", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });

  await connection.removePath({ path: "/workspace/nothing", force: true });
  await assert.rejects(connection.removePath({ path: "/workspace/nothing" }), /Not found/);
});

test("the connection's stop stops compute once and tolerates a stopped sandbox", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const { connection } = await provider(fake).start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;

  await connection.stop();
  assert.equal(sandbox.record.stops, 1);
  await connection.stop();
  assert.equal(sandbox.record.stops, 1);
});

test("onSessionIdle stops compute and keeps the disk", async () => {
  const fake = fakeDaytona();
  fake.snapshots.add("eve-tpl-deadbeef");
  const env = provider(fake);
  await env.start(sessionContext, undefined, { snapshotId: "eve-tpl-deadbeef" });
  const sandbox = fake.sandboxes.get(sessionName("session-1"))!;

  await env.onSessionIdle(sessionContext, { name: sessionName("session-1") });
  assert.equal(sandbox.record.stops, 1);
  // Idle keeps the disk: only an ended session deletes.
  assert.equal(sandbox.record.deletes, 0);
});

test("a build off Vercel without a Daytona key skips the template", async (t) => {
  const { DAYTONA_API_KEY: _key, VERCEL: _vercel, ...env } = process.env;
  t.mock.property(process, "env", env);
  // GitHub Actions: nothing to prepare, so the bundle check still runs.
  const { ctx, logs } = prepareContext();
  assert.equal(await daytonaEnvironment().prepare(ctx), null);
  assert.match(logs.join("\n"), /skipping the Daytona template/);
});
