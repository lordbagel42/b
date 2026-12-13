// Tests the one-off title repair: pull the message text back out of a report's details, recompute
// the title, and update only the rows that were stored clipped. The details fixtures are built with
// reportDetails() itself, so the shape under test is the shape the :bug: reaction actually writes.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.B_OWNER_SLACK_ID = "U_OWNER";

const { reportDetails } = await import("../agent/lib/bug-reaction.ts");
const { backfillReportTitles, messageTextFromDetails, recomputedTitle } = await import("../agent/lib/report-title-backfill.ts");

// The message that became r_9ce7ba7636, and the title it was filed with before the cut was removed.
const REAL_MESSAGE = "the tool i have updates the body but has no way to touch the edit history, and this is what it should say";
const REAL_CLIPPED = "the tool i have updates the body but has no way to touch the edit history, and…";

const detailsFor = (text: string, over: Partial<Parameters<typeof reportDetails>[0]> = {}) =>
  reportDetails({
    channelId: "C123",
    ts: "1796933117.245189",
    text,
    authorId: "U_GUEST",
    authorName: "sam",
    permalink: "https://hc.slack.com/archives/C123/p1796933117245189",
    ...over,
  });

test("the message text comes back out of a reportDetails() body", () => {
  assert.equal(messageTextFromDetails(detailsFor(REAL_MESSAGE)), REAL_MESSAGE);
  assert.equal(messageTextFromDetails(detailsFor("  spaced around  \n")), "spaced around");
  // A thread reply's details carry a thread root and the ts lines as well; the body still parses.
  const withRoot = detailsFor("still broken", { threadTs: "1.0", threadRootText: "printer is down again\nsecond line" });
  assert.equal(messageTextFromDetails(withRoot), "still broken");
  assert.match(withRoot, /Thread root: printer is down again/);
});

test("only the first paragraph comes back: the body ends at the next blank line", () => {
  const multi = "the printer is on fire\nit started after the update\n\nthen this second paragraph is not the title";
  assert.equal(messageTextFromDetails(detailsFor(multi)), "the printer is on fire\nit started after the update");
  // Which is still enough, because the title is the first line of it.
  assert.equal(recomputedTitle({ title: "the printer is on fire…", details: detailsFor(multi) }), "the printer is on fire");
});

test("details that aren't a :bug: reaction report have no message text", () => {
  // report_issue writes free text with no "Message from …" header.
  const toolReport = "What happened: the tool cut a title at 80 characters.\n\nExpected: no cut.";
  assert.equal(messageTextFromDetails(toolReport), undefined);
  assert.equal(messageTextFromDetails(""), undefined);
  // A message with no text: reportDetails writes a placeholder, which is not a title.
  assert.equal(messageTextFromDetails(detailsFor("")), undefined);
});

test("a clipped title is recomputed from the message, and an unclipped one is left alone", () => {
  assert.equal(recomputedTitle({ title: REAL_CLIPPED, details: detailsFor(REAL_MESSAGE) }), REAL_MESSAGE);
  // Already right: the same title, so there is nothing to write.
  assert.equal(recomputedTitle({ title: REAL_MESSAGE, details: detailsFor(REAL_MESSAGE) }), undefined);
  // A message that really does end in an ellipsis settles after one pass: recomputing it again gives
  // the same string, so it is never rewritten a second time.
  const endsInEllipsis = "the printer prints at 300 dpi but only when it feels like it…";
  assert.equal(recomputedTitle({ title: endsInEllipsis, details: detailsFor(endsInEllipsis) }), undefined);
  // Text that can't be parsed leaves the row alone rather than inventing a title.
  assert.equal(recomputedTitle({ title: "a clipped title…", details: "no header here" }), undefined);
});

// A stand-in for the Postgres pool: the two statements the backfill runs, against a row list.
class FakeDb {
  rows: { id: string; title: string; details: string }[];
  updates: { id: string; title: string }[] = [];
  queries: string[] = [];
  constructor(rows: { id: string; title: string; details: string }[]) {
    this.rows = rows.map((r) => ({ ...r }));
  }
  async query(text: string, values?: unknown[]) {
    this.queries.push(text);
    if (text.includes("select id, title, details from b_report")) {
      assert.equal(values?.[0], "…", "the select asks for titles ending in an ellipsis");
      return { rows: this.rows.filter((r) => r.title.endsWith("…")).map((r) => ({ ...r })) };
    }
    if (text.includes("update b_report set title")) {
      const [id, title] = values as [string, string];
      const row = this.rows.find((r) => r.id === id);
      assert.ok(row, `updated a row that was never selected: ${id}`);
      row.title = title;
      this.updates.push({ id, title });
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${text}`);
  }
}

test("the backfill fixes the clipped rows, skips what it can't read, and is idempotent", async () => {
  const db = new FakeDb([
    { id: "r_9ce7ba7636", title: REAL_CLIPPED, details: detailsFor(REAL_MESSAGE) },
    // Already whole: the query never selects it, and nothing may write to it.
    { id: "r_whole", title: "the printer integration is on fire", details: detailsFor("the printer integration is on fire") },
    // Ends in an ellipsis but isn't a reaction report: unreadable, so it stays exactly as it is.
    { id: "r_tool", title: "a title I wrote with an ellipsis…", details: "What happened: something\n\nExpected: better" },
    // A second clipped row, multi-line, to prove it takes the first line only.
    { id: "r_multi", title: "the printer is on fire and…", details: detailsFor("the printer is on fire and everything else too\nmore detail") },
  ]);

  const first = await backfillReportTitles(db);
  assert.deepEqual(first, { changed: ["r_9ce7ba7636", "r_multi"], scanned: 3 });
  assert.deepEqual(db.updates, [
    { id: "r_9ce7ba7636", title: REAL_MESSAGE },
    { id: "r_multi", title: "the printer is on fire and everything else too" },
  ]);
  assert.equal(db.rows.find((r) => r.id === "r_tool")!.title, "a title I wrote with an ellipsis…");

  // Running it again changes nothing: the repaired titles no longer end in an ellipsis.
  const second = await backfillReportTitles(db);
  assert.deepEqual(second, { changed: [], scanned: 1 });
  assert.equal(db.updates.length, 2);
});

test("the real row's before and after, byte for byte", async () => {
  const db = new FakeDb([{ id: "r_9ce7ba7636", title: REAL_CLIPPED, details: detailsFor(REAL_MESSAGE) }]);
  await backfillReportTitles(db);
  const title = db.rows[0]!.title;
  assert.equal(title, REAL_MESSAGE);
  assert.equal(title.length, 105);
  assert.deepEqual(Buffer.from(title), Buffer.from(REAL_MESSAGE));
  // What it read as before, from the old 79-character cut: 76 characters, "and", then the ellipsis.
  assert.equal(REAL_CLIPPED, `${REAL_MESSAGE.slice(0, 79).trimEnd()}…`);
});
