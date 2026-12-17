import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";

process.env.B_OWNER_SLACK_ID = "UOWNER";
process.env.B_OWNER_SMS = "+12025550123";
process.env.PBX_CALLS_URL = "https://pbx.invalid";
process.env.PBX_CALLS_TOKEN = "fixture";
process.env.VERCEL_ENV = "development";
const { commitments, privateOwner } = await import("../agent/lib/routines/commitments.ts");
const { decision, setPreference, shouldNotify, remindOwner } = await import("../agent/lib/routines/notifications.ts");

test("only the actual owner in a one-to-one conversation has access", () => {
  function allowed(id: string, type?: string, via?: string) {
    const current = { principalId: id, authenticator: "slack", attributes: { role: "owner", via } };
    return privateOwner({ session: { auth: { current } }, conversation: { space: type ? { type } : null } } as never);
  }
  assert.equal(allowed("UOWNER", "direct"), true);
  assert.equal(allowed("UGUEST", "direct"), false);
  assert.equal(allowed("UOWNER", "shared"), false);
  assert.equal(allowed("UOWNER"), false);
  for (const via of ["events", "mcp", "eval", "worker-report", "worker", "voice", "sms", "routine"]) {
    assert.equal(allowed("UOWNER", "direct", via), false);
  }
});

test("attention precedes ordinary work, ties are stable, source failures do not leak details", async () => {
  const item = (id: string, status: string) => ({ id, status, updated: "2026-12-12T01:00:00Z", title: "two\nlines" });
  const readers = {
    worker: async () => [item("w2", "failed"), item("w1", "failed")],
    board: async () => [{ ...item("b1", "doing"), priority: 1 }],
    routine: async () => [item("r1", "last run ok")],
    interaction: async () => [item("i1", "pending")],
    promise: async () => [item("p1", "unsent")],
    report: async () => {
      throw new Error("sensitive DB error");
    },
  };
  const first = await commitments(5, readers);
  const second = await commitments(5, Object.fromEntries(Object.entries(readers).reverse()));
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.items.map((t) => t.id),
    ["i1", "p1", "w1", "w2", "b1"],
  );
  assert.equal(first.items[0].title, "two lines");
  assert.equal(first.omitted, 1);
  assert.deepEqual(first.unavailable, ["report"]);
  assert.doesNotMatch(JSON.stringify(first), /sensitive/);
});

test("failure-only, silent and briefing never accidentally opt in to escalation", () => {
  for (const failure of [true, false]) {
    assert.deepEqual(decision("immediate", failure), { deliver: true, track: false });
    assert.deepEqual(decision("silent", failure), { deliver: false, track: false });
    assert.deepEqual(decision("failure_only", failure), { deliver: failure, track: false });
    assert.deepEqual(decision("briefing", failure), { deliver: false, track: true });
    assert.deepEqual(decision("escalate", failure), { deliver: true, track: true });
    assert.deepEqual(decision("escalate_phone", failure), { deliver: true, track: true });
  }
});

test("no defaults create reminders; briefing durably queues before consuming delivery", async (t) => {
  const writes: unknown[][] = [];
  let mode: string | undefined;
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, args: unknown[]) => {
    if (sql.includes("create table")) return { rows: [] };
    if (sql.includes("select * from b_notification_policy")) return { rows: mode ? [{ mode, revision: 3, minutes: null }] : [] };
    if (sql.includes("insert into b_notice")) {
      writes.push(args);
      return { rows: [] };
    }
    throw new Error("unexpected query");
  });
  const event = { source: "worker" as const, id: "w1", eventId: "w1:t1", title: "job", failed: false, status: "done" };
  await remindOwner(); // Never attempts a DM or a claim outside production.
  assert.ok("error" in (await setPreference("worker", "escalate", 0)));
  assert.equal(await shouldNotify(event), true);
  mode = "silent";
  assert.equal(await shouldNotify(event), false);
  assert.equal(writes.length, 0);
  mode = "briefing";
  assert.equal(await shouldNotify(event), false);
  assert.deepEqual(writes[0].slice(1), ["worker", "w1:t1", "w1", "job", "done", 3, null]);
});

test("phone escalation runs without a prompt in private owner chat and cannot be enabled in development", async () => {
  const { default: dynamic } = await import("../agent/tools/notification_preferences.ts");
  const resolve = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]];
  const current = { authenticator: "slack", principalId: "UOWNER", attributes: { role: "owner" } };
  const session = { auth: { current } };
  assert.equal(await resolve({ session, conversation: { space: { type: "shared" } } }), null);
  const tool = await resolve({ session, conversation: { space: { type: "direct" } } });
  const input = { action: "set", source: "routine", mode: "escalate_phone", minutes: 45 };
  assert.equal(tool.approval.request({ session, toolInput: input }), "not-applicable");
  assert.equal(tool.approval.response({ response: { principal: { ...current, principalId: "UGUEST" } } }).status, "rejected");
  assert.match(tool.approval.prompt({ input }), /real phone calls.*configured cell.*routine.*45 minutes.*once an hour.*cost money/);
  assert.match(tool.approval.prompt({ input: { ...input, mode: "escalate" } }), /Slack DM.*No phone calls/);
  assert.ok("error" in (await setPreference("routine", "escalate_phone", 45)));
});

test("a claimed phone batch calls only the owner once, never confirms a challenge, and uses a generic opening", async (t) => {
  const attempts: any[] = [];
  const openings: string[] = [];
  let due = 3;
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, args: unknown[]) => {
    if (sql.includes("create table") || sql.includes("p.mode='escalate'")) return { rowCount: 0 };
    if (sql.includes("p.mode='escalate_phone'")) {
      assert.match(sql, /acknowledged_at is null and n.reminded_at is null/);
      assert.match(sql, /claimed_at <= now\(\)-interval '1 hour'/);
      const rowCount = due;
      due = 0;
      return { rowCount };
    }
    if (sql.includes("delete from b_phone_opening")) return { rowCount: 0 };
    if (sql.includes("insert into b_phone_opening")) {
      openings.push(String(args[2]));
      return { rowCount: 1 };
    }
    throw new Error("unexpected query");
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://pbx.invalid/v1/calls");
    const body = JSON.parse(String(init.body));
    attempts.push(body);
    if (attempts.length === 1)
      return Response.json({ error: "needs_confirmation", confirmation_token: "fixture", dial: body.target.number }, { status: 409 });
    return Response.json({ ...body, call_id: "fixture", b_call_id: "a".repeat(32), state: "queued" });
  });
  process.env.VERCEL_ENV = "production";
  t.after(() => {
    process.env.VERCEL_ENV = "development";
  });
  await remindOwner();
  await remindOwner();
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].target, { type: "pstn", number: "+12025550123" });
  assert.equal(attempts[0].confirmation, undefined);
  assert.deepEqual(openings, []);
  due = 2;
  await remindOwner();
  assert.equal(attempts.length, 2);
  assert.deepEqual(openings, ["You have unacknowledged updates. Please check your commitments inbox."]);
});
