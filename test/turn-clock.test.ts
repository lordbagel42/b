// Offline check of the shared turn-start registry: begin/offset/end, unknown turns, and the
// bounded-map clear. No eve runtime, network, or database.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  beginTurn,
  endTurn,
  mark,
  markRecallEnd,
  markRecallStart,
  offsetMs,
  recallOffsets,
  turnMarks,
} from "../agent/lib/models/turn-clock.ts";

test("offsetMs is undefined for an unknown turn", () => {
  assert.equal(offsetMs("clock-session-unknown", "clock-turn-unknown"), undefined);
});

test("beginTurn then offsetMs measures from the begin, endTurn forgets it", () => {
  beginTurn("clock-session-a", "clock-turn-a");
  const offset = offsetMs("clock-session-a", "clock-turn-a");
  assert.equal(typeof offset, "number");
  assert.ok(offset! >= 0);

  endTurn("clock-session-a", "clock-turn-a");
  assert.equal(offsetMs("clock-session-a", "clock-turn-a"), undefined);
});

test("endTurn on an unknown turn is a no-op, and turns are keyed by session and turn", () => {
  endTurn("clock-session-b", "clock-turn-b");
  beginTurn("clock-session-b", "clock-turn-b");
  assert.equal(offsetMs("clock-session-b", "clock-turn-other"), undefined);
  assert.equal(offsetMs("clock-session-other", "clock-turn-b"), undefined);
  assert.equal(typeof offsetMs("clock-session-b", "clock-turn-b"), "number");
  endTurn("clock-session-b", "clock-turn-b");
});

test("recallOffsets is undefined for an unknown turn, a tracked turn with no recall start, and undefined turn ids", () => {
  assert.equal(recallOffsets("clock-session-recall-unknown", "clock-turn-recall-unknown"), undefined);
  assert.equal(recallOffsets("clock-session-recall-unknown", undefined), undefined);
  assert.doesNotThrow(() => {
    markRecallStart("clock-session-recall-unknown", undefined);
    markRecallEnd("clock-session-recall-unknown", undefined);
    // Marks on an unknown turn do not create an entry.
    markRecallStart("clock-session-recall-unknown", "clock-turn-recall-unknown");
    markRecallEnd("clock-session-recall-unknown", "clock-turn-recall-unknown");
  });
  assert.equal(recallOffsets("clock-session-recall-unknown", "clock-turn-recall-unknown"), undefined);
  assert.equal(offsetMs("clock-session-recall-unknown", "clock-turn-recall-unknown"), undefined);

  beginTurn("clock-session-recall-none", "clock-turn-recall-none");
  assert.equal(recallOffsets("clock-session-recall-none", "clock-turn-recall-none"), undefined);
  // An end mark without a start still leaves recallOffsets undefined.
  markRecallEnd("clock-session-recall-none", "clock-turn-recall-none");
  assert.equal(recallOffsets("clock-session-recall-none", "clock-turn-recall-none"), undefined);
  endTurn("clock-session-recall-none", "clock-turn-recall-none");
});

test("recall marks measure offsets from the turn start, first mark wins, and endTurn clears them", async () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  beginTurn("clock-session-recall", "clock-turn-recall");
  markRecallStart("clock-session-recall", "clock-turn-recall");
  const started = recallOffsets("clock-session-recall", "clock-turn-recall");
  assert.ok(started);
  assert.equal(typeof started.at, "number");
  assert.ok(started.at >= 0);
  // With no end mark yet, end falls back to now.
  assert.ok(started.end >= started.at);

  await sleep(10);
  // Second start mark is ignored: at is still the first mark's offset.
  markRecallStart("clock-session-recall", "clock-turn-recall");
  markRecallEnd("clock-session-recall", "clock-turn-recall");
  const ended = recallOffsets("clock-session-recall", "clock-turn-recall");
  assert.ok(ended);
  assert.equal(ended.at, started.at);
  assert.ok(ended.end >= ended.at);

  await sleep(10);
  // Second end mark is ignored too.
  markRecallEnd("clock-session-recall", "clock-turn-recall");
  assert.deepEqual(recallOffsets("clock-session-recall", "clock-turn-recall"), ended);

  endTurn("clock-session-recall", "clock-turn-recall");
  assert.equal(recallOffsets("clock-session-recall", "clock-turn-recall"), undefined);
  assert.equal(offsetMs("clock-session-recall", "clock-turn-recall"), undefined);
  // Marks after the turn ended do not resurrect it or its marks.
  markRecallStart("clock-session-recall", "clock-turn-recall");
  assert.equal(recallOffsets("clock-session-recall", "clock-turn-recall"), undefined);

  // Beginning the turn again replaces the entry, marks and all.
  beginTurn("clock-session-recall", "clock-turn-recall");
  markRecallStart("clock-session-recall", "clock-turn-recall");
  assert.ok(recallOffsets("clock-session-recall", "clock-turn-recall"));
  beginTurn("clock-session-recall", "clock-turn-recall");
  assert.equal(recallOffsets("clock-session-recall", "clock-turn-recall"), undefined);
  endTurn("clock-session-recall", "clock-turn-recall");
});

test("mark names steps as offsets from the turn start, first name wins, and the turn clears them", async () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // No turn tracked yet: naming a step neither creates an entry nor throws.
  assert.doesNotThrow(() => mark("clock-session-mark-unknown", "clock-turn-mark-unknown", "early"));
  assert.equal(turnMarks("clock-session-mark-unknown", "clock-turn-mark-unknown"), undefined);
  assert.equal(turnMarks("clock-session-mark-unknown", undefined), undefined);

  beginTurn("clock-session-mark", "clock-turn-mark");
  assert.equal(turnMarks("clock-session-mark", "clock-turn-mark"), undefined, "no marks yet");
  mark("clock-session-mark", "clock-turn-mark", "soulCold");
  const first = turnMarks("clock-session-mark", "clock-turn-mark");
  assert.ok(first);
  assert.equal(typeof first.soulCold, "number");
  assert.ok(first.soulCold! >= 0);

  await sleep(10);
  // Repeating a name is ignored, so a tool loop cannot move the mark it already set.
  mark("clock-session-mark", "clock-turn-mark", "soulCold");
  assert.deepEqual(turnMarks("clock-session-mark", "clock-turn-mark"), first);

  mark("clock-session-mark", "clock-turn-mark", "atlas");
  const both = turnMarks("clock-session-mark", "clock-turn-mark");
  assert.ok(both);
  assert.deepEqual(Object.keys(both).sort(), ["atlas", "soulCold"]);
  assert.ok(both.atlas! >= both.soulCold!);

  // Bounded: past six names the extras are dropped rather than growing the log line.
  for (const name of ["m3", "m4", "m5", "m6", "m7", "m8"]) mark("clock-session-mark", "clock-turn-mark", name);
  const capped = turnMarks("clock-session-mark", "clock-turn-mark");
  assert.ok(capped);
  assert.equal(Object.keys(capped).length, 6);
  assert.ok(!("m8" in capped));

  endTurn("clock-session-mark", "clock-turn-mark");
  assert.equal(turnMarks("clock-session-mark", "clock-turn-mark"), undefined);
  mark("clock-session-mark", "clock-turn-mark", "late");
  assert.equal(turnMarks("clock-session-mark", "clock-turn-mark"), undefined, "marks never resurrect a turn");
});

test("marks written through one module instance are visible to the other", async () => {
  const copyA = await loadTurnClockCopy("marks-a");
  const copyB = await loadTurnClockCopy("marks-b");
  copyA.beginTurn("clock-session-mark-dual", "clock-turn-mark-dual");
  copyB.mark("clock-session-mark-dual", "clock-turn-mark-dual", "satellites");
  const marks = copyA.turnMarks("clock-session-mark-dual", "clock-turn-mark-dual");
  assert.deepEqual(Object.keys(marks ?? {}), ["satellites"]);
  copyA.endTurn("clock-session-mark-dual", "clock-turn-mark-dual");
  assert.equal(copyB.turnMarks("clock-session-mark-dual", "clock-turn-mark-dual"), undefined);
});

test("the registry clears wholesale past 200 entries instead of growing without bound", () => {
  for (let i = 0; i <= 202; i += 1) beginTurn("clock-session-bounded", `clock-turn-${i}`);
  beginTurn("clock-session-bounded", "clock-turn-last");
  assert.equal(offsetMs("clock-session-bounded", "clock-turn-0"), undefined);
  assert.equal(typeof offsetMs("clock-session-bounded", "clock-turn-last"), "number");
  endTurn("clock-session-bounded", "clock-turn-last");
});

// The eve bundler emits two tree-shaken copies of turn-clock.ts into different chunks (the
// instrumentation chunk keeps beginTurn, the resolver chunk keeps only offsetMs), so in
// production this module exists twice per process and the copies must rendezvous on the
// shared globalThis store. A query string makes Node/tsx load a distinct module record
// from the same file, which simulates the dual-bundle-copy situation honestly.
async function loadTurnClockCopy(copy: string) {
  const specifier = new URL(`../agent/lib/models/turn-clock.ts?copy=${copy}`, import.meta.url).href;
  return (await import(specifier)) as typeof import("../agent/lib/models/turn-clock.ts");
}

test("two module instances of turn-clock share one store, in both directions", async () => {
  const copyA = await loadTurnClockCopy("a");
  const copyB = await loadTurnClockCopy("b");
  assert.notStrictEqual(
    copyA.beginTurn,
    copyB.beginTurn,
    "query-string imports must be distinct module records",
  );

  assert.doesNotThrow(() => copyA.beginTurn("clock-session-dual", "clock-turn-dual"));
  assert.equal(typeof copyB.offsetMs("clock-session-dual", "clock-turn-dual"), "number");
  copyB.endTurn("clock-session-dual", "clock-turn-dual");
  assert.equal(copyA.offsetMs("clock-session-dual", "clock-turn-dual"), undefined);

  copyB.beginTurn("clock-session-dual", "clock-turn-dual-2");
  assert.equal(typeof copyA.offsetMs("clock-session-dual", "clock-turn-dual-2"), "number");
  copyA.endTurn("clock-session-dual", "clock-turn-dual-2");
  assert.equal(copyB.offsetMs("clock-session-dual", "clock-turn-dual-2"), undefined);
});

test("the bounded clear is shared across module instances and never throws", async () => {
  const copyA = await loadTurnClockCopy("bounded-a");
  const copyB = await loadTurnClockCopy("bounded-b");
  assert.doesNotThrow(() => {
    for (let i = 0; i <= 202; i += 1) copyA.beginTurn("clock-session-dual-bounded", `clock-turn-${i}`);
    copyA.beginTurn("clock-session-dual-bounded", "clock-turn-last");
  });
  assert.equal(copyB.offsetMs("clock-session-dual-bounded", "clock-turn-0"), undefined);
  assert.equal(typeof copyB.offsetMs("clock-session-dual-bounded", "clock-turn-last"), "number");
  assert.doesNotThrow(() => copyB.endTurn("clock-session-dual-bounded", "clock-turn-last"));
  assert.equal(copyA.offsetMs("clock-session-dual-bounded", "clock-turn-last"), undefined);
});
