import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import pg from "pg";

// Expose the authored callbacks without an eve runtime, and keep posts and files offline.
const posts: string[] = [];
const files: string[] = [];
Object.assign(globalThis, { jobPosts: posts, jobFiles: files });
const modules = new Map([
  ["eve/channels", "export const defineChannel = x => x, GET = () => {}, POST = () => {}; export class SessionStrandedError {}"],
  ["eve/schedules", "export const defineDynamicSchedules = x => x"],
  ["../lib/slack-bot.js", "export const slackBot = () => ({openDM: async () => ({id: 'owner'})})"],
  [
    "../lib/outbound.js",
    `export async function post(app, thread, text) {
    if (thread === 'unreachable' || (thread === 'owner' && globalThis.dmOffline)) throw Error('offline');
    globalThis.jobPosts.push(text);
  }`,
  ],
  ["@vercel/blob", "export async function put(path) { globalThis.jobFiles.push(path) }"],
]);
registerHooks({
  resolve(specifier, context, next) {
    const stub = modules.get(specifier);
    return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context);
  },
});

const workers = (await import("../agent/tools/workers.ts")).default as any;
const channel = (await import("../agent/channels/routine-runs.ts")).default as any;
const schedule = (await import("../agent/schedules/routines.ts")).default as any;
const { overview } = await import("../agent/lib/routines.ts");
const { finishTurn } = await import("../agent/lib/workers.ts");

let status: string;
let pausedBy: string | undefined;
let pendingError: unknown;
let command: unknown;
let failures: number;
let finished: unknown[];
(pg.Pool.prototype as any).query = async (sql: string, args: unknown[] = []) => {
  if (sql.startsWith("create table")) return {};
  if (sql.includes("b_notification_policy")) return { rows: [] };
  if (sql.startsWith("select * from b_worker")) return { rows: [{ id: "w", status, worker_auth: {} }] };
  if (sql.includes("set command_until = now()")) {
    if (command || status !== "working") return { rowCount: 0 };
    command = args[1];
    return { rowCount: 1 };
  }
  if (sql.includes("set command_until = null")) {
    assert.equal(args[2], command);
    command = undefined;
    if (args[1]) status = "cancelled";
    return {};
  }
  if (sql.includes("insert into b_worker_report")) return { rowCount: status === "cancelled" ? 0 : 1 };
  if (sql.includes("from b_routine_run where routine")) {
    assert.match(sql, /started_at > p.paused_at/);
    return {
      rows: Array.from({ length: failures || 1 }, () => ({
        paused_by: pausedBy,
        pending_error: pendingError,
        ok: failures ? false : null,
        note: "broken",
      })),
    };
  }
  if (sql.startsWith("update b_routine_pause")) {
    pendingError = null;
    return {};
  }
  if (sql.startsWith("insert into b_routine_pause")) {
    pausedBy = String(args[1]);
    pendingError = args[2];
    failures = 0;
    return {};
  }
  if (sql.startsWith("insert into b_routine_run")) return { rowCount: 1 };
  if (sql.startsWith("update b_routine_run")) {
    finished = args;
    return {};
  }
  if (sql.startsWith("select display, payload")) return { rows: [{ display: "lights" }] };
  if (sql.startsWith("select display, execution_id"))
    return { rows: [{ display: "lights", execution_id: finished[0], ok: finished[1], note: finished[2] }] };
  assert.fail(sql);
};

beforeEach(() => {
  status = "working";
  pausedBy = undefined;
  command = pendingError = undefined;
  failures = 0;
  finished = [];
  posts.length = files.length = 0;
});

for (const outcome of ["send error", "read error", "ignored", "refused", "failed", "applied"]) {
  test(`worker cancel: ${outcome}`, async () => {
    const ctx = {
      session: { auth: { current: { attributes: { role: "owner" } } } },
      to: () => ({
        async send() {
          if (outcome === "send error") throw Error("unreachable");
          return {
            async result() {
              assert.equal(status, "working");
              const concurrent = await tool.execute({ action: "message", id: "w", text: "continue" }, ctx);
              assert.match(concurrent.error, /in progress/);
              if (outcome === "read error") throw Error("timeout");
              return { outcome };
            },
          };
        },
      }),
    };
    const tool = await workers[Symbol.for("eve.dynamic")](ctx);
    const result = await tool.execute({ action: "cancel", id: "w" }, ctx);
    if (outcome === "applied") assert.equal(result.cancelled, true);
    else assert.ok(result.error && !result.cancelled);
    assert.equal(await finishTurn("w", "turn", "done", "answer"), outcome !== "applied");
  });
}

async function fire(executionId: string, quiet = true, threadId = "home") {
  let target: object | undefined;
  await schedule.run({
    payload: { ability: "lights-on", quiet, args: {}, destination: { app: "slack", threadId } },
    occurrence: { executionId, name: "lights--unique", displayName: "lights", scheduledAt: new Date().toISOString() },
    schedule: { disable: async () => assert.equal(failures, 3) },
    to: (_channel: unknown, state: object) => ({
      async send() {
        target = state;
      },
    }),
  });
  if (!target) return;
  const ctx = { channel: { state: { ...channel.state, ...target } } };
  return (name: string, data: unknown) => channel.events[name]({ data }, ctx);
}

test("a pause consumes the streak, and retrying that occurrence doesn't run the job", async () => {
  failures = 3;
  assert.equal(await fire("pause"), undefined);
  assert.match(posts[0], /paused.*broken/);
  assert.equal(await fire("pause"), undefined);
  assert.ok(await fire("enabled"));
  failures = 2;
  assert.ok(await fire("still-enabled"));
  failures = 3;
  assert.equal(await fire("pause-again"), undefined);
});

test("a pause retries just the notice and falls back to the owner DM", async () => {
  failures = 3;
  Object.assign(globalThis, { dmOffline: true });
  await assert.rejects(fire("pause", true, "unreachable"), /offline/);
  Object.assign(globalThis, { dmOffline: false });
  assert.equal(await fire("pause", true, "unreachable"), undefined);
  assert.equal(await fire("pause", true, "unreachable"), undefined);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /paused.*broken/);
});

const reply = { kind: "text", phase: "reply", value: "Lights on" };
test("quiet replay saves the reply without announcing success, but still reports failure", async () => {
  const emit = (await fire("quiet"))!;
  await emit("call.settled", { outcome: "completed", output: { slug: "lights-on", ok: true } });
  await emit("content.completed", reply);
  await emit("turn.settled", { outcome: "completed" });
  assert.deepEqual(files, ["routines/lights/quiet.md"]);
  assert.deepEqual(posts, []);
  assert.deepEqual(finished, ["quiet", true, null]);
  const fail = (await fire("broken"))!;
  await fail("turn.settled", { outcome: "failed", error: { message: "unavailable" } });
  assert.match(posts[0], /failed: unavailable/);
});

test("failed replay can still explain the problem in a quiet routine", async () => {
  const emit = (await fire("fallback"))!;
  await emit("call.settled", { outcome: "completed", output: { slug: "lights-on", ok: false } });
  await emit("content.completed", { ...reply, value: "Check the hub" });
  assert.match(posts[0], /Check the hub/);
});

test("failed result delivery survives a completed turn and history identifies the stored reply", async () => {
  const emit = (await fire("run42", false, "unreachable"))!;
  await emit("call.settled", { outcome: "completed", output: { slug: "lights-on", ok: true } });
  await emit("content.completed", reply);
  await emit("turn.settled", { outcome: "completed" });
  const run = (await overview("lights"))[0].runs[0];
  assert.equal(run.ok, false);
  assert.match(run.error!, /Delivery failed: offline/);
  assert.equal(files[0], `routines/lights/${run.executionId}.md`);
});
