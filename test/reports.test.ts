// Reports are records the self-improvement extension reads as host signals, and its cycle reports
// write each outcome back so my_reports shows the draft PR, the merge or the reason. No Postgres and
// no Slack: pg's Pool.query is a fake.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import pg from "pg";

let rows: Record<string, unknown>[] = [];
let signalQuery: { text: string; values: unknown[] } | undefined;
let updates: unknown[][] = [];
let updatesSql: string[] = [];
let sent = new Map<string, string>();

(pg.Pool.prototype as any).query = async function (text: string, values: unknown[] = []) {
  if (text.includes("from b_report where status in")) {
    signalQuery = { text, values };
    return { rows, rowCount: rows.length };
  }
  if (text.startsWith("update b_report")) {
    updates.push(values);
    updatesSql.push(text);
    return { rows: [{ id: values[0], status: values[1], note: values[2] }], rowCount: 1 };
  }
  if (text.includes("from b_self_improvement_report")) {
    const url = sent.get(values[0] as string);
    return { rows: url ? [{ url }] : [], rowCount: url ? 1 : 0 };
  }
  return { rows: [], rowCount: 0 };
};

const { deliverCycleReport, reportOutcome, reportSignals } = await import("../agent/lib/reports.ts");

// The 0.3.0 shape: with an experiment, findings is that experiment's finding (controller.mjs, reportFor).
const cycle = (experiment: Record<string, unknown>, findingId = "report:r_0123456789") => ({
  id: "rep-1",
  date: "2026-12-16",
  status: "review",
  checks: [],
  findings: [{ id: findingId, summary: "s" }],
  experiment: { id: "x1", hypothesis: { findingId, hypothesis: "h" }, ...experiment } as never,
});

beforeEach(() => {
  rows = [];
  signalQuery = undefined;
  updates = [];
  updatesSql = [];
  sent = new Map();
});

test("the two oldest waiting reports become top-priority host findings within the extension's limits", async () => {
  rows = [
    { id: "r_aaaaaaaaaa", kind: "bug", title: "cards drop tables", details: "x".repeat(2000) },
    { id: "r_bbbbbbbbbb", kind: "feature", title: "join huddles", details: "as a participant" },
  ];
  const [bug, feature] = await reportSignals();
  assert.deepEqual(
    { id: bug!.id, metric: bug!.metric, count: bug!.count, length: bug!.summary.length },
    { id: "report:r_aaaaaaaaaa", metric: "correction", count: 1, length: 1000 },
  );
  // Oldest first, two at a time: the extension only considers its top three findings.
  assert.match(signalQuery!.text, /order by created_at limit \$1/);
  assert.deepEqual(signalQuery!.values, [2]);
  assert.equal(feature!.id, "report:r_bbbbbbbbbb");
  assert.equal(feature!.metric, "correction");
  assert.ok(feature!.summary.startsWith("join huddles\n\nas a participant"));
});

test("an experiment settles its report: draft PR is fixed, merge is shipped, rejection is wontfix with the reason", () => {
  const pr = { pr: 7, url: "https://github.com/lordbagel42/b/pull/7" };
  assert.deepEqual(reportOutcome(cycle({ status: "review", candidate: pr })), {
    id: "r_0123456789",
    status: "fixed",
    note: `Draft PR ${pr.url} is waiting for review.`,
  });
  assert.equal(reportOutcome(cycle({ status: "merged", candidate: pr }))?.status, "shipped");
  // A no-action rejection never gets a hypothesis; the finding still names the report.
  assert.deepEqual(reportOutcome(cycle({ status: "rejected", reason: "not reproducible on main", hypothesis: undefined })), {
    id: "r_0123456789",
    status: "wontfix",
    note: "not reproducible on main",
  });
  // Still coding, or a finding from telemetry rather than a report: no status to write.
  assert.equal(reportOutcome(cycle({ status: "coding" })), null);
  assert.equal(reportOutcome(cycle({ status: "merged" }, "tool:bash")), null);
});

test("a report already delivered returns its receipt without posting again, and still records the outcome", async () => {
  sent.set("rep-1", "https://slack.com/archives/D1/p1");
  const receipt = await deliverCycleReport(cycle({ status: "merged", candidate: { pr: 7, url: "u" } }));
  assert.deepEqual(receipt, { status: "already-sent", id: "rep-1", url: "https://slack.com/archives/D1/p1" });
  assert.deepEqual(updates, [["r_0123456789", "shipped", "Merged u."]]);
});

test("a settled report never moves back to fixed", async () => {
  sent.set("rep-1", "https://slack.com/archives/D1/p1");
  await deliverCycleReport(cycle({ status: "review", candidate: { pr: 7, url: "u" } }));
  assert.ok(updatesSql.at(-1)!.includes("status not in ('shipped','wontfix','duplicate')"));
});
