// Offline check of the shared turn-start registry: begin/offset/end, unknown turns, and the
// bounded-map clear. No eve runtime, network, or database.
import assert from "node:assert/strict";
import { test } from "node:test";

import { beginTurn, endTurn, offsetMs } from "../agent/lib/turn-clock.ts";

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

test("the registry clears wholesale past 200 entries instead of growing without bound", () => {
  for (let i = 0; i <= 202; i += 1) beginTurn("clock-session-bounded", `clock-turn-${i}`);
  beginTurn("clock-session-bounded", "clock-turn-last");
  assert.equal(offsetMs("clock-session-bounded", "clock-turn-0"), undefined);
  assert.equal(typeof offsetMs("clock-session-bounded", "clock-turn-last"), "number");
  endTurn("clock-session-bounded", "clock-turn-last");
});
