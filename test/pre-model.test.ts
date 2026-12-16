// Offline check of the pre-model latency log: fake turn/model events go straight to the
// provider's handlers, no eve runtime, network, or database. One pre_model line per turn.
import assert from "node:assert/strict";
import { test } from "node:test";

import provider from "../agent/instrumentation/pre-model.ts";
import { mark, markRecallEnd, markRecallStart } from "../agent/lib/models/turn-clock.ts";

const ctx = { state: { get: () => undefined, set: () => {} } };

function handlers() {
  const events = provider.events;
  assert.ok(events?.["turn.started"], "turn.started handler");
  assert.ok(events?.["model.call.started"], "model.call.started handler");
  assert.ok(events?.["turn.settled"], "turn.settled handler");
  return {
    started: events["turn.started"]!,
    modelStarted: events["model.call.started"]!,
    settled: events["turn.settled"]!,
  };
}

function captureLogs(run: () => void): string[] {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    run();
  } finally {
    console.log = original;
  }
  return lines;
}

const turnStarted = (sessionId: string, turnId: string) =>
  ({ type: "turn.started", sessionId, turnId }) as never;

const modelStarted = (sessionId: string, turnId: string) =>
  ({
    type: "model.call.started",
    scope: { sessionId, rootSessionId: sessionId, turnId, runId: "run-1", attempt: 0 },
    model: { modelId: "test-model", provider: "test" },
  }) as never;

const turnSettled = (sessionId: string, turnId: string) =>
  ({ type: "turn.settled", sessionId, turnId }) as never;

test("turn.started then model.call.started logs one pre_model line with ids only", () => {
  const { started, modelStarted: model } = handlers();
  const lines = captureLogs(() => {
    started(turnStarted("session-a", "turn-a"), ctx);
    model(modelStarted("session-a", "turn-a"), ctx);
    // A second model call in the same turn is a tool-loop step, not pre-model time.
    model(modelStarted("session-a", "turn-a"), ctx);
  });
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.startsWith("pre_model "));
  const parsed = JSON.parse(lines[0]!.slice("pre_model ".length)) as Record<string, unknown>;
  assert.equal(typeof parsed.ms, "number");
  assert.ok((parsed.ms as number) >= 0);
  assert.equal(parsed.session, "session-a");
  assert.equal(parsed.turn, "turn-a");
  assert.deepEqual(Object.keys(parsed).sort(), ["ms", "session", "turn"]);
});

test("a turn with a recall window logs at/end/after splitting ms, and a turn without one logs none of them", () => {
  const { started, modelStarted: model } = handlers();
  const lines = captureLogs(() => {
    started(turnStarted("session-recall", "turn-recall"), ctx);
    markRecallStart("session-recall", "turn-recall");
    markRecallEnd("session-recall", "turn-recall");
    model(modelStarted("session-recall", "turn-recall"), ctx);

    started(turnStarted("session-no-recall", "turn-no-recall"), ctx);
    model(modelStarted("session-no-recall", "turn-no-recall"), ctx);
  });
  assert.equal(lines.length, 2);

  const withRecall = JSON.parse(lines[0]!.slice("pre_model ".length)) as Record<string, unknown>;
  assert.equal(withRecall.session, "session-recall");
  assert.equal(withRecall.turn, "turn-recall");
  assert.equal(typeof withRecall.ms, "number");
  assert.equal(typeof withRecall.at, "number");
  assert.equal(typeof withRecall.end, "number");
  assert.equal(typeof withRecall.after, "number");
  const ms = withRecall.ms as number;
  const at = withRecall.at as number;
  const end = withRecall.end as number;
  const after = withRecall.after as number;
  assert.ok(at >= 0);
  assert.ok(at <= end, `at (${at}) <= end (${end})`);
  assert.equal(end + after, ms);

  const withoutRecall = JSON.parse(lines[1]!.slice("pre_model ".length)) as Record<string, unknown>;
  assert.equal(withoutRecall.session, "session-no-recall");
  assert.equal(withoutRecall.turn, "turn-no-recall");
  assert.equal(typeof withoutRecall.ms, "number");
  assert.ok(!("at" in withoutRecall), "no at without a recall window");
  assert.ok(!("end" in withoutRecall), "no end without a recall window");
  assert.ok(!("after" in withoutRecall), "no after without a recall window");
  assert.deepEqual(Object.keys(withoutRecall).sort(), ["ms", "session", "turn"]);
});

test("named steps log as marks, as offsets from the turn start, and never as extra lines", () => {
  const { started, modelStarted: model } = handlers();
  const lines = captureLogs(() => {
    started(turnStarted("session-marks", "turn-marks"), ctx);
    mark("session-marks", "turn-marks", "soulCold");
    mark("session-marks", "turn-marks", "atlas");
    model(modelStarted("session-marks", "turn-marks"), ctx);
  });
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!.slice("pre_model ".length)) as Record<string, unknown>;
  const marks = parsed.marks as Record<string, number>;
  assert.deepEqual(Object.keys(marks).sort(), ["atlas", "soulCold"]);
  assert.ok(marks.soulCold! >= 0);
  assert.ok(marks.atlas! >= marks.soulCold!);
  assert.ok(marks.atlas! <= (parsed.ms as number), "a mark cannot land after the first model call");
});

test("a model call with no recorded turn start logs nothing", () => {
  const { modelStarted: model } = handlers();
  const lines = captureLogs(() => model(modelStarted("session-b", "turn-b"), ctx));
  assert.deepEqual(lines, []);
});

test("turn.settled drops a turn that ended with no model call", () => {
  const { started, modelStarted: model, settled } = handlers();
  const lines = captureLogs(() => {
    started(turnStarted("session-c", "turn-c"), ctx);
    settled(turnSettled("session-c", "turn-c"), ctx);
    model(modelStarted("session-c", "turn-c"), ctx);
  });
  assert.deepEqual(lines, []);
});
