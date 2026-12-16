import assert from "node:assert/strict";
import { test } from "node:test";
import { asLine, DEEP_MAX_CHARS, DEFAULT_MAX_CHARS } from "../agent/lib/memory/dream.ts";
import { alternateModel, readDream } from "../agent/lib/memory/dream-reader.ts";
import { lagging, scheduledWindow } from "../agent/lib/memory/dream-progress.ts";

const at = (hour: number) => new Date(Date.UTC(2026, 11, 10, hour)).toISOString();
const text = [1, 2, 3, 4]
  .map((hour) =>
    asLine({ at: at(hour), place: "slack:T:C", sessionId: `s${hour}`, app: "slack", role: "user", author: "alice", text: "one\nline" }),
  )
  .join("\n");
const pack = { text, from: at(0), through: at(4), lines: 4, tokens: 80, chars: text.length, truncated: false };
const signal = new AbortController().signal;

test("the first Boise pass after 03:00 looks back a day; only an applied day suppresses retries", () => {
  const applied = new Date(at(7));
  const plan = (hour: number, day: string | null) => scheduledWindow(applied, day, null, new Date(at(hour)));
  assert.equal(plan(9, null).maxChars, DEFAULT_MAX_CHARS); // 02:00 MST
  assert.deepEqual(plan(10, null), { since: at(-14), maxChars: DEEP_MAX_CHARS, deepDay: "2026-12-10" });
  assert.equal(plan(17, "2026-12-09").deepDay, "2026-12-10"); // late or failed run
  assert.deepEqual(plan(19, "2026-12-10"), { since: at(7), maxChars: DEFAULT_MAX_CHARS, deepDay: null });
  const summer = scheduledWindow(applied, "2027-07-01", null, new Date("2027-07-02T09:15:00Z"));
  assert.equal(summer.deepDay, "2027-07-02"); // 03:15 MDT
});

test("downtime keeps older backlog and partial deep reports resume behind the routine cursor", () => {
  const overdue = scheduledWindow(new Date(at(-72)), "2026-12-07", null, new Date(at(8)));
  assert.equal(overdue.deepDay, "2026-12-10");
  assert.equal(overdue.since, at(-72));
  const resumed = scheduledWindow(new Date(at(9)), "2026-12-09", new Date(at(-5)), new Date(at(14)));
  assert.equal(resumed.since, at(-5));
  assert.equal(resumed.maxChars, DEEP_MAX_CHARS);
});

test("a thrown primary read splits on transcript boundaries, preserving source and order", async () => {
  const parts: string[] = [];
  const result = await readDream(
    pack,
    async (window, model) => {
      if (!model) throw new Error("busy");
      assert.equal(model, alternateModel);
      assert.equal(window.lines, 2);
      parts.push(window.text);
      return window.through;
    },
    signal,
  );
  assert.equal(parts.join("\n"), text);
  assert.match(parts[0]!, /place slack:T:C, session s1\] alice: one line/);
  assert.equal(result.report, `${at(2)}\n\n${at(4)}`);
  assert.equal(result.through, at(4));
});

test("an empty answer is not coverage; a failed slice never advances past a hole", async () => {
  const partial = await readDream(pack, async (window, model) => (model && window.through === at(2) ? "first" : " "), signal);
  assert.equal(partial.status, "partial");
  assert.equal(partial.through, at(2));
  assert.equal(partial.lines, 2);
  const failed = await readDream(pack, async () => null, signal);
  assert.equal(failed.status, "failed");
  assert.equal(failed.through, pack.from);
  await assert.rejects(
    readDream(pack, async () => "bad", AbortSignal.abort()),
    /abort/i,
  );
});

test("lag requires real unread work and alerts at most once per six hours", () => {
  const now = Date.parse(at(8));
  assert.equal(lagging(undefined, null, now), false);
  assert.equal(lagging(at(3), null, now), false);
  assert.equal(lagging(at(2), null, now), true);
  assert.equal(lagging(at(1), new Date(at(7)), now), false);
});
