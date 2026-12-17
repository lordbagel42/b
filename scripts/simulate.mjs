// Run in a fresh Node process. Never load a developer's credentials or grant network access.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

assert.equal(process.permission.has("net"), false, "Use pnpm simulate (network access must be denied)");
// pg is stubbed below; the URL only satisfies lib/db.ts, and nothing can connect to it.
process.env = { B_OWNER_SLACK_ID: "UOFFLINE", PBX_CALLS_URL: "https://pbx.invalid", POSTGRES_URL: "postgres://offline.invalid/simulator" };
const now = Date.parse("2026-01-05T08:00:00Z");
Date.now = () => now;
// Native Node strips types without launching a compiler subprocess. Resolve the project's
// extensionless and emitted .js imports back to their TypeScript source.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts")) {
      const file = new URL(specifier.replace(/\.js$/, "") + ".ts", context.parentURL);
      if (existsSync(file)) return next(file.href, context);
    }
    return next(specifier, context);
  },
});

const [kind, arg, scenario, ...extra] = process.argv.slice(2);
const report = { simulation: kind, model: null, match: null, memories: [], tools: [], reply: null, stateChanges: [] };
const print = console.log;
// The real resolver emits timing logs. Only the structured trace belongs on stdout.
console.log = () => {};

// Only the columns used by the fixtures. Run the application's actual updates, including
// the worker token guard and cancellation CASE, against a disposable in-memory database.
const db = new DatabaseSync(":memory:");
db.exec(`
  create table ability_phrase (phrase text, slug text, args text, reply text, disabled_at integer);
  insert into ability_phrase values ('turn off lights','lights','{"power":"off"}','Lights off.',null);
  create table ability_run (slug text, ok integer, kind text, note text, detail text);
  create table b_worker (id text, env text, status text, command_until integer, command_id text, updated_at integer, cancelling integer, turn_key text);
  insert into b_worker (id,env,status,cancelling) values ('w-demo','development','working',0);
  create table b_routine (display text primary key, payload text, updated_at integer);
  create table b_routine_run (execution_id text primary key, routine text, display text);
  create table b_phone_opening (bridge_id text primary key, call_id text, text text, session_id text, expires_at_ms integer);
`);
db.function("now", Date.now);
const unexpected = [];
pg.Pool.prototype.query = async (sql, params = []) => {
  try {
    // Schema bootstrap is unnecessary; the morning fixture has no previous runs or pauses.
    if (/^\s*create /i.test(sql) || sql.includes("left join b_routine_pause")) return { rows: [], rowCount: 0 };
    const statement = db.prepare(sql.replace("interval '2 minutes'", "120000").replace(/::(boolean|text)/g, ""));
    const bindings = Object.fromEntries(params.map((v, i) => [i + 1, typeof v === "boolean" ? Number(v) : v]));
    if (!statement.columns().length) return { rows: [], rowCount: statement.run(bindings).changes };
    const rows = statement.all(bindings);
    for (const row of rows) {
      if (row.args) row.args = JSON.parse(row.args);
      if (row.id === "w-demo") row.worker_auth = workerAuth;
    }
    return { rows, rowCount: rows.length };
  } catch (error) {
    unexpected.push(error);
    throw error;
  }
};

const { slackAuth } = await import("../agent/lib/owner.ts");
const owner = slackAuth(process.env.B_OWNER_SLACK_ID);
const workerAuth = { ...owner, attributes: { ...owner.attributes, via: "worker" } };
const dynamic = Symbol.for("eve.dynamic");

async function turn(auth, content) {
  const { default: agent } = await import("../agent/agent.ts");
  const { saidIn } = await import("../agent/lib/said.ts");
  const input = [{ kind: "text", text: content }];
  const messages = [{ role: "user", content }];
  const cache = new Map();
  const ctx = {
    session: { id: "offline", auth: { current: auth } },
    turn: { id: "turn", input },
    messages: async () => messages,
    memo: async (key, load) => {
      const id = JSON.stringify(key);
      if (!cache.has(id)) cache.set(id, await load());
      if (key[0] === "dispatch") report.match = cache.get(id);
      return cache.get(id);
    },
  };
  const select = () => agent.model[dynamic](ctx);
  const selected = await select();
  const model = selected.model ?? selected;
  report.model = model.modelId ?? model;
  if (report.model !== "dispatch") {
    const { matchNotes } = await import("../agent/lib/memory/recall.ts");
    const { chunks } = await import("../agent/lib/memory/relevant.ts");
    const notes = chunks("home.md", "- Lights are grouped by room.\n- Morning briefing includes the calendar.");
    report.memories = (await matchNotes(saidIn(messages), notes, { signal: new AbortController().signal })).picked;
    report.stop = "Provider boundary; keyword recall only. No model request made.";
    return;
  }
  const [call] = (await model.doGenerate({ prompt: [] })).content;
  const fixtureResult = { ok: true };
  report.tools.push({ name: call.toolName, input: JSON.parse(call.input), fixtureResult });
  messages.push(
    { role: "assistant", content: [call] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, output: { type: "json", value: fixtureResult } }] },
  );
  const reply = await select();
  assert.ok(selected.modelContextWindowTokens > 0 && reply.modelContextWindowTokens > 0);
  assert.equal(reply.model.modelId, "dispatch");
  report.reply = (await reply.model.doGenerate({ prompt: [] })).content[0].text;
  report.stateChanges = db.prepare("select kind,slug,note from ability_run").all();
}

async function routine(name) {
  const { default: schedule } = await import("../agent/schedules/routines.ts");
  const auth = await schedule.auth({ principal: owner });
  await schedule.run({
    occurrence: { name, executionId: "run-1", scheduledAt: new Date(now).toISOString() },
    payload: {
      when: "every morning",
      task: "Prepare my morning briefing.",
      ability: "",
      args: {},
      quiet: false,
    },
    to: (_, target) => ({
      async send(message, options) {
        report.delivery = { target, message, options };
        await turn({ ...owner, ...auth }, message);
      },
    }),
  });
  report.stateChanges = db.prepare("select * from b_routine_run").all();
}

async function cancelFailed() {
  const { default: workers } = await import("../agent/tools/workers.ts");
  const snapshot = () => db.prepare("select status, cancelling, command_id is not null as leased from b_worker").get();
  const ctx = {
    session: { id: "offline", auth: { current: owner } },
    to: (_, target) => ({
      async send(message, { auth }) {
        assert.deepEqual(auth, workerAuth);
        report.delivery = { target, message };
        report.stateChanges.push(snapshot());
        return {
          result: async () => {
            throw new Error("fixture receipt timeout");
          },
        };
      },
    }),
  };
  const input = { action: "cancel", id: "w-demo" };
  report.stateChanges.push(snapshot());
  const result = await workers[dynamic](ctx).execute(input, ctx);
  report.tools.push({ name: "workers", input, result });
  report.stateChanges.push(snapshot());
}

async function missedOutbound() {
  const { leaveOpening, takeOpening } = await import("../agent/lib/voice/call-ends.ts");
  const call = { call_id: "demo", b_call_id: "1".repeat(32), flow: "b-voice", state: "ringing" };
  const snapshot = () => db.prepare("select count(*) as pending from b_phone_opening").get();
  await leaveOpening(call, "Your briefing is ready.", "offline", 30);
  report.stateChanges.push(snapshot());
  report.unrelatedOpening = await takeOpening("2".repeat(32));
  report.stateChanges.push(snapshot());
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://pbx.invalid/v1/calls/demo");
    assert.equal(options.method, "GET");
    report.fixtureStatus = { ...call, state: "ended", cause: "no_answer", ended_at: new Date(now).toISOString() };
    return Response.json(report.fixtureStatus);
  };
  report.opening = await takeOpening(call.b_call_id);
  report.stateChanges.push(snapshot());
}

if (!extra.length && kind === "slack" && arg?.trim() && !scenario)
  await turn(
    { ...owner, attributes: { ...owner.attributes, directCommand: "yes" } },
    `<slack_message>\n<content>\n${arg}\n</content>\n</slack_message>`,
  );
else if (!extra.length && kind === "routine" && arg === "morning-briefing" && !scenario) await routine(arg);
else if (!extra.length && kind === "worker" && arg === "--scenario" && scenario === "cancel-failed") await cancelFailed();
else if (!extra.length && kind === "voice" && arg === "--scenario" && scenario === "missed-outbound") await missedOutbound();
else {
  console.error(
    "Usage: pnpm simulate slack 'text' | routine morning-briefing | worker --scenario cancel-failed | voice --scenario missed-outbound",
  );
  process.exit(2);
}
if (unexpected.length) throw unexpected[0];
print(JSON.stringify(report, null, 2));
