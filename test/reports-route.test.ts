// Tests the reports channel's routes: the status update, and the one-off title backfill that shares
// its path prefix. No Postgres: pg's Pool.query is replaced with a fake that serves the rows the
// backfill asks for, so the route runs for real from the request to the JSON it answers with.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import pg from "pg";

process.env.B_OWNER_SLACK_ID = "U_OWNER";
process.env.B_REPORTS_TOKEN = "reports-token";

const { reportDetails } = await import("../agent/lib/bug-reaction.ts");
const { default: channel } = await import("../agent/channels/reports.ts");

type Row = { id: string; title: string; details: string; status?: string };

let rows: Row[] = [];
let updates: { id: string; title: string }[] = [];
let statements: string[] = [];

// Every statement the route makes goes through here instead of a real database.
(pg.Pool.prototype as any).query = async function (text: string, values?: unknown[]) {
  statements.push(text);
  if (text.includes("create table if not exists b_report")) return { rows: [], rowCount: 0 };
  if (text.includes("select id, title, details from b_report")) {
    return { rows: rows.filter((r) => r.title.endsWith("…")), rowCount: 1 };
  }
  if (text.includes("update b_report set title")) {
    const [id, title] = values as [string, string];
    const row = rows.find((r) => r.id === id);
    if (!row) throw new Error(`no row ${id}`);
    row.title = title;
    updates.push({ id, title });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes("update b_report set status")) {
    const [id, status] = values as [string, string];
    const row = rows.find((r) => r.id === id);
    return {
      rows: row ? [{ ...row, status, session_id: null, auth: null, note: null, created_at: new Date(0), updated_at: new Date(0), kind: "bug" }] : [],
      rowCount: row ? 1 : 0,
    };
  }
  return { rows: [], rowCount: 0 };
};

const REAL_MESSAGE = "the tool i have updates the body but has no way to touch the edit history, and this is what it should say";
const REAL_CLIPPED = "the tool i have updates the body but has no way to touch the edit history, and…";
const details = reportDetails({ channelId: "C123", ts: "1.2", text: REAL_MESSAGE, authorId: "U_GUEST", authorName: "sam" });

const route = (channel as any).routes.find((r: any) => r.path === "/eve/v1/reports/:id");
const call = (path: string, init: { auth?: string; body?: string } = {}) =>
  route.handler(
    new Request(`http://b.test${path}`, {
      method: "POST",
      headers: { ...(init.auth ? { authorization: `Bearer ${init.auth}` } : {}), ...(init.body ? { "content-type": "application/json" } : {}) },
      ...(init.body ? { body: init.body } : {}),
    }),
    { params: { id: path.split("/").pop() }, attachSession: () => ({ send: async () => undefined }) } as any,
  );

beforeEach(() => {
  rows = [{ id: "r_9ce7ba7636", title: REAL_CLIPPED, details, status: "needs-info" }];
  updates = [];
  statements = [];
});

test("the backfill route is the one literal the :id route serves, and needs the reports token", async () => {
  // No token, no work: the same bearer check as the status route.
  const denied = await call("/eve/v1/reports/backfill-titles");
  assert.equal(denied.status, 401);
  assert.equal(statements.length, 0);

  // No body at all: this is the backfill, not a status update, so it must not hit the zod check.
  const res = await call("/eve/v1/reports/backfill-titles", { auth: "reports-token" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, changed: 1, ids: ["r_9ce7ba7636"], scanned: 1 });
  assert.deepEqual(updates, [{ id: "r_9ce7ba7636", title: REAL_MESSAGE }]);

  // Second run: nothing left to rewrite.
  const again = await call("/eve/v1/reports/backfill-titles", { auth: "reports-token" });
  assert.deepEqual(await again.json(), { ok: true, changed: 0, ids: [], scanned: 0 });
  assert.equal(updates.length, 1);
});

test("a real report id still goes down the status route", async () => {
  const res = await call("/eve/v1/reports/r_9ce7ba7636", { auth: "reports-token" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /status must be one of/);
  // Nothing was rewritten: the backfill only ran for the literal path.
  assert.equal(updates.length, 0);
});

test("an oversized report note identifies the field and its limit", async () => {
  const res = await call("/eve/v1/reports/r_9ce7ba7636", {
    auth: "reports-token",
    body: JSON.stringify({ status: "shipped", note: "x".repeat(2001) }),
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /note.*2000/);
  assert.equal(statements.length, 0);
});

test("an unknown id with a valid body is a 404, not a backfill", async () => {
  const res = await call("/eve/v1/reports/r_nope", { auth: "reports-token", body: JSON.stringify({ status: "shipped" }) });
  assert.equal(res.status, 404);
  assert.equal(updates.length, 0);
});
