// A filed report is stored and posted to the Amp thread's webhook under the stored id. No Postgres and
// no network: pg's Pool.query and fetch are fakes.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import pg from "pg";

let inserted: unknown[][] = [];
let posted: { url: string; headers: Record<string, string>; body: any }[] = [];
let status = 200;

(pg.Pool.prototype as any).query = async function (text: string, values: unknown[] = []) {
  if (text.includes("insert into b_report")) {
    inserted.push(values);
    // A retry with the same source key returns the row the first attempt stored.
    return { rows: [{ id: "r_0123456789" }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};
globalThis.fetch = (async (url: string, init: RequestInit) => {
  posted.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
  return new Response(null, { status });
}) as typeof fetch;

const { submitReport } = await import("../agent/lib/reports.ts");
const report = {
  kind: "bug",
  title: "cards drop tables",
  details: "steps",
  auth: { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } },
  sessionId: "sess_1",
  idempotencyKey: "sess_1:call_1",
  where: { channel: "C1" },
};

beforeEach(() => {
  inserted = [];
  posted = [];
  status = 200;
  process.env.B_ISSUE_WEBHOOK_URL = "https://amp.example/hook";
});

test("a report is posted to the Amp thread under the id it was stored with", async () => {
  const { id } = await submitReport(report);
  assert.equal(id, "r_0123456789");
  assert.equal(inserted.length, 1);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.url, "https://amp.example/hook");
  assert.equal(posted[0]!.headers["idempotency-key"], "sess_1:call_1");
  assert.deepEqual(
    { id: posted[0]!.body.id, title: posted[0]!.body.title, reporter: posted[0]!.body.reporter, where: posted[0]!.body.where },
    { id: "r_0123456789", title: "cards drop tables", reporter: "slack:U1 (owner)", where: { channel: "C1" } },
  );
});

test("a report fails loudly when the thread can't take it or isn't configured", async () => {
  status = 500;
  await assert.rejects(submitReport(report), /Report failed: HTTP 500/);
  delete process.env.B_ISSUE_WEBHOOK_URL;
  inserted = [];
  await assert.rejects(submitReport(report), /B_ISSUE_WEBHOOK_URL is missing/);
  assert.equal(inserted.length, 0);
});
