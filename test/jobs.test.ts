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
  ["eve/schedules", "export const defineDynamicSchedules = x => x, isScheduleAuth = () => false"],
  [
    "../lib/outbound.js",
    `export async function dmOwner(text) {
    if (globalThis.dmOffline) throw Error('offline');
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
const { overview } = await import("../agent/lib/routines/routines.ts");
const { finishTurn } = await import("../agent/lib/workers/workers.ts");
const { startOwnerRun } = await import("../agent/lib/routines/owner-run.ts");

let status: string;
let pausedBy: string | undefined;
let pendingError: unknown;
let command: unknown;
let failures: number;
let finished: unknown[];
const mirrored: string[] = [];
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
  if (sql.startsWith("insert into b_routine (display")) {
    mirrored.push(String(args[0]));
    return {};
  }
  if (sql.startsWith("delete from b_routine where display")) {
    mirrored.push(`-${String(args[0])}`);
    return {};
  }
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
  posts.length = files.length = mirrored.length = 0;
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

test("a report no conversation can take is written for the owner, not as a prompt to b", async () => {
  const { ownerText } = await import("../agent/channels/workers.ts");
  const text = ownerText([
    { worker: { id: "w-1", title: "Check the deploy" }, status: "done", text: "It is live." },
    { worker: { id: "w-2", title: "Fix the cron" }, status: "error", text: "" },
  ]);
  assert.equal(text, "Background job *Check the deploy* (w-1) finished.\nIt is live.\n\nBackground job *Fix the cron* (w-2) failed.");
  assert.doesNotMatch(text, /Not typed by your owner|Tell your owner/);
});

async function fireRun(executionId: string, quiet = true, payload: Record<string, unknown> = {}) {
  let target: object | undefined;
  let message: string | undefined;
  await schedule.run({
    payload: { ability: "", task: "Do the thing.", quiet, args: {}, ...payload },
    occurrence: { executionId, name: "lights--unique", displayName: "lights", scheduledAt: new Date().toISOString() },
    schedule: { disable: async () => assert.equal(failures, 3) },
    to: (_channel: unknown, state: object) => ({
      async send(text: string) {
        message = text;
        target = state;
      },
    }),
  });
  if (!target) return;
  const ctx = { channel: { state: { ...channel.state, ...target } } };
  const emit = (name: string, data: unknown) => channel.events[name]({ data }, ctx);
  return { emit, target: target as any, state: ctx.channel.state, message: message! };
}

async function fire(executionId: string, quiet = true) {
  return (await fireRun(executionId, quiet, { ability: "lights-on", args: {} }))?.emit;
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

test("a pause notifies the owner DM, and a notice that failed is retried", async () => {
  failures = 3;
  Object.assign(globalThis, { dmOffline: true });
  await assert.rejects(fire("pause"), /offline/);
  Object.assign(globalThis, { dmOffline: false });
  assert.equal(await fire("pause"), undefined);
  assert.equal(await fire("pause"), undefined);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /paused.*broken/);
});

const reply = { kind: "text", phase: "reply", value: "Lights on" };
test("an owner routine's final reply is saved as a log line and never posted", async () => {
  const run = (await fireRun("plain", false))!;
  assert.equal(run.target.postReply, false);
  // The payload mirror is keyed by eve's unique name, so two routines with one label stay apart, and
  // the row creation wrote under the label goes, so the routine isn't listed twice.
  assert.deepEqual(mirrored, ["lights--unique", "-lights"]);
  await run.emit("content.completed", reply);
  await run.emit("turn.settled", { outcome: "completed" });
  assert.deepEqual(files, ["routines/lights/plain.md"]);
  assert.deepEqual(posts, []);
  assert.equal(run.state.sent, false);
  assert.equal(run.state.deliveryError, "");
  assert.deepEqual(finished, ["plain", true, null]);
  // What the task sends itself is untouched: only the reply is dropped.
  const fail = (await fireRun("broken"))!;
  await fail.emit("turn.settled", { outcome: "failed", error: { message: "unavailable" } });
  assert.match(posts[0], /failed: unavailable/);
});

test("the routine prompt says the final reply is a log line, and quiet means don't message", async () => {
  const normal = (await fireRun("prompt", false))!;
  assert.match(normal.message, /final reply is not posted anywhere/);
  assert.match(normal.message, /send_message/);
  assert.match(normal.message, /Do the thing\./);
  const quiet = (await fireRun("prompt-quiet", true))!;
  assert.match(quiet.message, /don't message your owner unless something needs their attention/);
  const ability = (await fireRun("ability", true, { ability: "lights-on", args: {} }))!;
  assert.match(ability.message, /^\[replay ability\] lights-on \{\}$/m);
});

test("a failed turn still notifies the owner DM even with a quiet routine", async () => {
  const run = (await fireRun("quietfail", true))!;
  await run.emit("turn.settled", { outcome: "failed", error: { message: "ping failed" } });
  assert.equal(posts.length, 1);
  assert.match(posts[0], /failed: ping failed/);
});

test("a code schedule through startOwnerRun still posts its final reply to the owner DM", async () => {
  let target: any;
  await startOwnerRun(
    ((_channel: unknown, state: object) => ({
      async send() {
        target = state;
      },
    })) as any,
    "b:curiosity",
    "Curiosity",
    "Look around.",
    false,
  );
  assert.equal(target.postReply, true);
  const ctx = { channel: { state: { ...channel.state, ...target } } };
  await channel.events["content.completed"]({ data: { ...reply, value: "Found a new speaker" } }, ctx);
  await channel.events["turn.settled"]({ data: { outcome: "completed" } }, ctx);
  assert.deepEqual(posts, ["Found a new speaker"]);
  assert.match(files[0], /^routines\/Curiosity\/b:curiosity:/);
  assert.equal(ctx.channel.state.sent, true);
});

test("failed result delivery survives a completed turn and history identifies the stored reply", async () => {
  let target: any;
  await startOwnerRun(
    ((_channel: unknown, state: object) => ({
      async send() {
        target = state;
      },
    })) as any,
    "b:home",
    "Home check",
    "Check the house.",
  );
  const ctx = { channel: { state: { ...channel.state, ...target } } };
  Object.assign(globalThis, { dmOffline: true });
  await channel.events["content.completed"]({ data: reply }, ctx);
  Object.assign(globalThis, { dmOffline: false });
  await channel.events["turn.settled"]({ data: { outcome: "completed" } }, ctx);
  assert.equal(finished[1], false);
  const run = (await overview("lights"))[0].runs[0];
  assert.equal(run.ok, false);
  assert.match(run.error!, /Delivery failed: offline/);
  assert.equal(files[0], `routines/Home check/${finished[0]}.md`);
});
