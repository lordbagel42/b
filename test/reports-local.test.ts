// Tests the time-boxed switch that sends bug reports back to b instead of the engineer's webhook
// (B_REPORTS_LOCAL_UNTIL, set for the day the owner's Claude limits ran out). No Postgres and no
// network: pg's Pool.query is a fake that records inserts, and fetch only counts calls.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import pg from "pg";

type Insert = unknown[];

let inserts: Insert[] = [];
let selects = 0;

// Every statement the reports module makes goes through here instead of a real database.
(pg.Pool.prototype as any).query = async function (text: string, values?: unknown[]) {
  if (text.includes("insert into b_report")) {
    inserts.push(values ?? []);
    return { rows: [{ id: values?.[0], delivery: values?.[7] }], rowCount: 1 };
  }
  if (text.includes("select * from b_report")) {
    selects += 1;
    return { rows: [], rowCount: 0 };
  }
  return { rows: [], rowCount: 0 };
};

let posted: { url: string; key: string | null }[] = [];
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  posted.push({ url: String(input), key: new Headers(init?.headers).get("idempotency-key") });
  return Response.json({ ok: true });
}) as typeof fetch;

const { reportsGoToB, submitReport } = await import("../agent/lib/reports.ts");

const WEBHOOK = "https://amp.test/issue-webhook";
const MINUTE = 60_000;
const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE).toISOString();
const report = () => ({ kind: "bug" as const, title: "the printer is on fire", details: "so it is", auth: null, idempotencyKey: "k1" });

beforeEach(() => {
  inserts = [];
  selects = 0;
  posted = [];
  process.env.B_REPAIR_INTAKE = "off";
  delete process.env.B_REPORTS_LOCAL_UNTIL;
  delete process.env.B_ISSUE_WEBHOOK_URL;
});

test("the switch is off with the variable missing, empty, or unparseable", () => {
  assert.equal(reportsGoToB(), false);
  process.env.B_REPORTS_LOCAL_UNTIL = "";
  assert.equal(reportsGoToB(), false);
  // A timestamp nobody can parse is a mistake, and a mistake must not point reports at nobody.
  for (const garbage of ["soon", "in 24 hours", "2026-13-45T99:99:99Z", "yesterday"]) {
    process.env.B_REPORTS_LOCAL_UNTIL = garbage;
    assert.equal(reportsGoToB(), false, garbage);
  }
});

test("a future timestamp is on, a past one is off, and the clock is what decides", () => {
  const until = inMinutes(60);
  process.env.B_REPORTS_LOCAL_UNTIL = until;
  const at = Date.parse(until);
  assert.equal(reportsGoToB(at - MINUTE), true);
  assert.equal(reportsGoToB(at), false); // the expiry moment itself is already off
  assert.equal(reportsGoToB(at + MINUTE), false);
  assert.equal(reportsGoToB(), true); // and with no clock passed in, it is now
});

test("with the switch on, the row is still filed and the webhook is never touched", async () => {
  process.env.B_REPORTS_LOCAL_UNTIL = inMinutes(60);
  process.env.B_ISSUE_WEBHOOK_URL = WEBHOOK; // set on purpose: local mode must ignore it

  const logged: string[] = [];
  const log = console.log;
  let filed: Awaited<ReturnType<typeof submitReport>>;
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    filed = await submitReport(report());
  } finally {
    console.log = log;
  }

  assert.match(filed.id, /^r_[0-9a-f]{10}$/);
  assert.equal(filed.delivered, "b");
  assert.deepEqual(posted, []);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]![0], filed.id);
  assert.deepEqual(logged, [`report_local ${JSON.stringify({ id: filed.id, kind: "bug" })}`]);
});

test("the switch on needs no webhook URL at all", async () => {
  process.env.B_REPORTS_LOCAL_UNTIL = inMinutes(60);
  const filed = await submitReport(report());
  assert.equal(filed.delivered, "b");
  assert.equal(inserts.length, 1);
  assert.deepEqual(posted, []);
});

test("an expired switch keeps today's behaviour: the report is posted to the webhook", async () => {
  process.env.B_REPORTS_LOCAL_UNTIL = inMinutes(-1);
  process.env.B_ISSUE_WEBHOOK_URL = WEBHOOK;
  const filed = await submitReport(report());
  assert.equal(filed.delivered, "amp");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.url, WEBHOOK);
  assert.equal(posted[0]!.key, "k1");
  assert.equal(inserts.length, 1);
});

test("unset keeps today's behaviour too, with the same id in the row and the POST", async () => {
  process.env.B_ISSUE_WEBHOOK_URL = WEBHOOK;
  const filed = await submitReport(report());
  assert.equal(filed.delivered, "amp");
  assert.deepEqual(
    posted.map((p) => p.url),
    [WEBHOOK],
  );
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]![0], filed.id);
});

test("the not-configured throw still fires when the switch is off and no URL is set", async () => {
  await assert.rejects(submitReport(report()), /Issue reporting isn't configured \(B_ISSUE_WEBHOOK_URL is missing\)\./);
  // Nothing filed: no orphan row for a report that went nowhere.
  assert.equal(inserts.length, 0);
  assert.deepEqual(posted, []);
});

test("the report_issue tool steers b to fix it itself while the switch is on", async () => {
  process.env.B_REPORTS_LOCAL_UNTIL = inMinutes(60);
  process.env.B_ISSUE_WEBHOOK_URL = WEBHOOK;
  const { default: tool } = await import("../agent/tools/report_issue.ts");
  const owner = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
  const ctx = {
    session: { id: "sess_1", auth: { current: owner } },
    callId: "call_1",
    channel: undefined,
    abortSignal: new AbortController().signal,
  };
  const result = await (tool as any).execute({ kind: "bug", title: "the printer is on fire", details: "so it is" }, ctx);
  assert.equal(result.reported, true);
  assert.match(result.id, /^r_[0-9a-f]{10}$/);
  assert.match(result.next, /No engineer is taking reports right now\./);
  assert.match(result.next, /Hand this to a worker to diagnose and fix it/);
  assert.deepEqual(result.stillOpen, []);
  assert.equal(selects, 1);
  assert.deepEqual(posted, []);

  // With the switch off the result keeps today's shape: no steering, the report went to the webhook.
  delete process.env.B_REPORTS_LOCAL_UNTIL;
  const normal = await (tool as any).execute({ kind: "bug", title: "the printer is on fire", details: "so it is" }, ctx);
  assert.deepEqual(Object.keys(normal).sort(), ["id", "reported", "stillOpen"]);
  assert.equal(posted.length, 1);
});
