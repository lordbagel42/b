import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import pg from "pg";
import { nextLocal } from "../agent/lib/routine-time.ts";

process.env.B_OWNER_SLACK_ID = "UOWNER";
const posts: string[] = [];
Object.assign(globalThis, { posts });
const fixtures = new Map([
  ["@vercel/blob", "export const get = async () => ({ statusCode: 200, stream: 'saved result' })"],
  ["../lib/outbound.js", "export const post = async (app, target, text) => globalThis.posts.push([app, target, text])"],
]);
registerHooks({
  resolve(specifier, context, next) {
    const stub = fixtures.get(specifier);
    return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context);
  },
});
const { control, listRoutines } = await import("../agent/lib/routine-control.ts");
const { routineCard, routineClick } = await import("../agent/lib/routine-card.ts");

const expression = { type: "cron", cron: "30 7 * * 1-5", timezone: "America/Boise" } as const;
test("next local occurrence follows DST, weekdays, numeric steps and one-offs", () => {
  const now = Date.parse("2026-03-06T18:00Z");
  assert.equal(nextLocal(expression, now), "2026-03-09T07:30-06:00[America/Boise]");
  assert.equal(nextLocal({ ...expression, cron: "*/15 10,11 * * *" }, now), "2026-03-06T11:15-07:00[America/Boise]");
  assert.equal(nextLocal({ ...expression, cron: "30 2 * * 0" }, now), "2026-03-15T02:30-06:00[America/Boise]");
  assert.equal(nextLocal({ type: "single", at: "2026-03-06T11:00", timezone: expression.timezone }, now), null);
});

const base = { displayName: "lights", expression, createdAt: 1, updatedAt: 1, scheduleId: "id" };
const active = { ...base, name: "lights--first", state: "active" } as const;
const paused = { ...base, name: "lights--second", state: "inactive" } as const;
const invoked: string[] = [];
const client = {
  list: async ({ cursor }) => (cursor ? { data: [paused], cursor: null } : { data: [active], cursor: "more" }),
  enable: async (name) => ({ ...active, name }),
  disable: async (name) => ({ ...paused, name }),
  invoke: async (name) => {
    invoked.push(name);
  },
};
const claims = new Set<string>();
let delivery = "failed";
(pg.Pool.prototype as any).query = async (sql: string, args: string[]) => {
  if (sql.startsWith("create table") || sql.startsWith("insert into b_routine_pause")) return {};
  if (sql.startsWith("select display, payload")) return { rows: [{ display: "lights", payload: { when: "weekdays" } }] };
  if (sql.startsWith("select display, execution_id"))
    return {
      rows: [
        { display: "lights", routine: active.name, execution_id: "a", execution: "failed", ok: false, delivery: "sent" },
        {
          display: "lights",
          routine: paused.name,
          execution_id: "b",
          execution: "completed",
          ok: false,
          delivery,
          pause_reason: "3 failures",
        },
      ],
    };
  if (sql.startsWith("insert into b_routine_action")) {
    const exists = claims.has(args[0]);
    claims.add(args[0]);
    return { rowCount: exists ? 0 : 1 };
  }
  if (sql.includes("set delivery = 'retrying'")) {
    assert.deepEqual(args, [paused.name, "b"]);
    if (delivery !== "failed") return { rows: [] };
    delivery = "retrying";
    return { rows: [{ display: "lights", destination: { app: "slack", threadId: "original" } }] };
  }
  if (sql.includes("set delivery = 'sent'")) {
    delivery = "sent";
    return {};
  }
  assert.fail(sql);
};

test("same label across pages: isolate histories, refuse stale cards and dedupe run/retry", async () => {
  const [a, b] = await listRoutines(client, "lights");
  assert.deepEqual(
    a.runs.map((r) => r.executionId),
    ["a"],
  );
  assert.equal(b.nextRunLocal, null);
  assert.equal(b.pauseReason, "3 failures");
  assert.ok((await control(client, a, "run", b.revision)).error);
  assert.equal((await control(client, a, "pause", a.revision)).state, "inactive");
  assert.equal((await control(client, b, "resume", b.revision)).state, "active");
  await Promise.all([control(client, a, "run", a.revision), control(client, a, "retry", a.revision)]);
  assert.deepEqual(invoked, [a.name]);
});

test("owner-only retry delivery button resends saved result once, never invokes", async () => {
  const [b] = await listRoutines(client, paused.name);
  const card = routineCard(b);
  assert.match(card.text, /Execution: completed.*Delivery: failed/);
  const button = card.blocks.at(-1).elements.find((item) => item.action_id === "routine_retry");
  const action = { actionId: button.action_id, value: button.value, user: { id: "UOWNER" } };
  assert.match(routineClick(action), /"action":"retry"/);
  assert.equal(routineClick({ ...action, user: { id: "UGUEST" } }), null);
  assert.equal(routineClick({ ...action, value: "bad" }), null);
  await Promise.all([control(client, b, "retry", b.revision), control(client, b, "retry", b.revision)]);
  assert.deepEqual(posts, [["slack", "original", "*lights*\nsaved result"]]);
  assert.equal(delivery, "sent");
  assert.ok(!invoked.includes(b.name));
});
