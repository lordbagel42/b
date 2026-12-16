import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { nextLocal } from "../agent/lib/routines/routine-time.ts";

process.env.B_OWNER_SLACK_ID = "UOWNER";
const { control, listRoutines } = await import("../agent/lib/routines/routine-control.ts");
const { routineCard, routineClick } = await import("../agent/lib/routines/routine-card.ts");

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
const delivery = "failed";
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

test("a run that completed has nothing to retry, and only the owner's clicks on a card count", async () => {
  const [b] = await listRoutines(client, paused.name);
  const card = routineCard(b);
  const buttons = card.blocks.at(-1).elements;
  assert.equal(
    buttons.find((item) => item.action_id === "routine_retry"),
    undefined,
  );
  assert.match((await control(client, b, "retry", b.revision)).error, /didn't fail/);
  assert.ok(!invoked.includes(b.name));
  const button = buttons.find((item) => item.action_id === "routine_card");
  const action = { actionId: button.action_id, value: button.value, user: { id: "UOWNER" } };
  assert.match(routineClick(action), /"action":"card"/);
  assert.equal(routineClick({ ...action, user: { id: "UGUEST" } }), null);
  assert.equal(routineClick({ ...action, value: "bad" }), null);
});
