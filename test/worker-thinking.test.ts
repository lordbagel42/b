// A worker's step explains itself with the reasoning of the model run that asked for the call.
// reasoning parts belong to the run that wrote them, so a call is never explained by a later run's
// thinking: the step card and the modal both show what the worker was actually thinking.
import assert from "node:assert/strict";
import { test } from "node:test";

import { emptySessionView, foldEvents } from "eve/events";
import { THINKING_STORED, thinkingFor } from "../agent/lib/workers/worker-thinking.ts";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 12, 0, 0, seconds)).toISOString();

function viewOf(runs: { runId: string; reasoning?: string }[]) {
  let line = 0;
  const ev = (type: string, data: unknown, seconds: number, scope: Record<string, string> = {}) => ({
    type,
    data,
    scope,
    meta: { position: { line: line++, index: 0 }, at: at(seconds), endOfLine: true },
  });
  const events: unknown[] = [ev("session.started", {}, 0), ev("turn.started", { turnId: "t1", cause: { deliveryId: "d1" }, follows: null }, 0, { turnId: "t1" })];
  runs.forEach((run, index) => {
    events.push(ev("model.requested", { runId: run.runId, owner: { turnId: "t1" } }, index * 10 + 1, { turnId: "t1", runId: run.runId }));
    if (run.reasoning !== undefined)
      events.push(
        ev(
          "content.completed",
          { partId: `${run.runId}.0`, runId: run.runId, kind: "reasoning", phase: "narration", value: run.reasoning },
          index * 10 + 2,
          { turnId: "t1", runId: run.runId },
        ),
      );
    events.push(ev("model.settled", { runId: run.runId, outcome: "completed", finishReason: "tool-calls" }, index * 10 + 3, { turnId: "t1", runId: run.runId }));
  });
  return foldEvents(emptySessionView(), events as never);
}

test("a call is explained by its own run, not the one that came after it", () => {
  const view = viewOf([
    { runId: "run-1", reasoning: "First look: the lockfile is stale,\nso read it." },
    { runId: "run-2", reasoning: "Now the build output." },
  ]);
  assert.equal(thinkingFor(view, "run-1"), "First look: the lockfile is stale, so read it.");
  assert.equal(thinkingFor(view, "run-2"), "Now the build output.");
  assert.equal(thinkingFor(view, "run-9"), null, "a run with no record explains nothing");
  assert.equal(thinkingFor(view, undefined), null);
});

test("stored reasoning is cut to its end, where the run says what it is about to do", () => {
  const view = viewOf([{ runId: "run-1", reasoning: `${"old ground ".repeat(200)}about to read the deployment logs` }]);
  const thinking = thinkingFor(view, "run-1")!;
  assert.equal(thinking.length, THINKING_STORED);
  assert.match(thinking, /about to read the deployment logs$/);
});
