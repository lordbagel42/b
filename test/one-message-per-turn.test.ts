// One turn is one Slack message. These drive the renderer's real event handlers over a stub Slack,
// with the step plan computed from folded facts, so what is checked is what Slack is asked to do:
// a turn opens a single message, and every later event updates or stops that one instead of opening
// another. The cases are the ones that really happened: a text part that never adopted the stream,
// a reply that arrived with no deltas, and a model event landing after the reply had gone out.
import assert from "node:assert/strict";
import { test } from "node:test";

import { emptySessionView, foldEvents, type SessionView } from "eve/events";

process.env.B_OWNER_SLACK_ID = "U1";
process.env.B_SLACK_BOT_USER_ID = "UBOT";
process.env.HACKCLUB_AI_API_KEY = "offline";
const { nativeStreaming } = await import("../agent/channels/slack.ts");

const TURN = "turn-1";
const T0 = Date.UTC(2026, 11, 12, 0, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** A turn with one tool call and its tokens, so the step plan has a row to rewrite. */
function viewForTurn(turnId = TURN, settled = true): SessionView {
  let line = 0;
  const ev = (type: string, data: unknown, seconds: number, scope: Record<string, string> = {}) => ({
    type,
    data,
    scope,
    meta: { position: { line: line++, index: 0 }, at: at(seconds), endOfLine: true },
  });
  const runId = `run-${turnId}`;
  const callId = `call-${turnId}`;
  return foldEvents(emptySessionView(), [
    ev("session.started", {}, 0),
    ev("turn.started", { turnId, cause: { deliveryId: "d1" }, follows: null }, 0, { turnId }),
    ev("model.requested", { runId, owner: { turnId } }, 1, { turnId, runId }),
    ev("model.started", { runId, modelId: "test/model-1", attempt: 0 }, 1, { turnId, runId }),
    ev(
      "call.requested",
      {
        callId,
        owner: { runId },
        capability: { kind: "tool", name: "satellite_exec", label: "Run df -h" },
        input: { command: "df -h" },
      },
      2,
      { turnId, runId },
    ),
    ev("call.started", { callId }, 2, { turnId, runId }),
    ev("call.settled", { callId, outcome: "completed", output: { exitCode: 0, stdout: "all good" } }, 5, { turnId, runId }),
    ev("usage.recorded", { owner: { runId }, kind: "model", usage: { inputTokens: 12_300, outputTokens: 812 } }, 11, { turnId, runId }),
    ...(settled
      ? [
          ev("model.settled", { runId, outcome: "completed", finishReason: "stop" }, 11, { turnId, runId }),
          ev("turn.settled", { turnId, outcome: "completed" }, 12, { turnId }),
        ]
      : []),
  ] as never);
}

type Sent = { op: string; body: Record<string, any> };

/** A stub Slack that records every call and hands out a new ts for each message it opens. */
function harness(view = viewForTurn()) {
  const sent: Sent[] = [];
  let messages = 0;
  const request = async (op: string, body: unknown) => {
    sent.push({ op, body: body as Record<string, any> });
    if (op === "chat.startStream" || op === "chat.postMessage") {
      messages += 1;
      return { ok: true, ts: `1700000000.0002${messages}` };
    }
    return { ok: true };
  };
  // `stepsMode` starts undefined, as it does on a channel state eve has just built.
  const state: Record<string, any> = {};
  const channel = { slack: { channelId: "C1", threadTs: "1.0", request }, state };
  let nexts = 0;
  const ipc: Record<string, unknown> = { channel, view, session: { id: "s1" } };
  const next = async () => {
    nexts += 1;
  };
  const fire = async (type: string, data: Record<string, unknown>, turnId = TURN) => {
    // The live row is throttled to one write a second; tests fire back-to-back events.
    state.stepsAt = 0;
    const handler = (nativeStreaming.events as Record<string, any>)[type];
    assert.ok(handler, `${type} handler`);
    await handler({ type, data, scope: { turnId } }, ipc, next);
  };
  return {
    state,
    nexts: () => nexts,
    fire,
    sent,
    opened: () => sent.filter((one) => one.op === "chat.startStream" || one.op === "chat.postMessage"),
    stopped: () => sent.filter((one) => one.op === "chat.stopStream" || one.op === "chat.update"),
  };
}

test("a refresh opens the turn's message and later ones update it, never a second message", async () => {
  const run = harness();
  await run.fire("model.settled", {});
  assert.equal(run.opened().length, 1);
  const ts = run.opened()[0]!.body.channel === "C1" ? "1700000000.00021" : "";

  // A workflow step rebuilds the channel state from what was saved, so the ts has to survive being
  // carried over rather than being handed in fresh.
  const kept = structuredClone(run.state);
  run.state.stepsAt = 0;
  Object.assign(run.state, kept);
  await run.fire("call.started", {});
  assert.equal(run.opened().length, 1, "still one message");
  const appends = run.sent.filter((one) => one.op === "chat.appendStream");
  assert.ok(appends.length >= 1);
  assert.ok(
    appends.every((one) => one.body.ts === ts),
    "every append lands in the turn's message",
  );
});

test("a text part with nothing in it does not cost the turn its message", async () => {
  const run = harness();
  await run.fire("model.settled", {});
  assert.equal(run.opened().length, 1);

  // eve sends the intermediate text of a tool-using call as its own part; this one is just a break.
  await run.fire("content.delta", { partId: "p-break", kind: "text", delta: "\n\n", phase: "reply" });
  await run.fire("content.completed", { partId: "p-break", kind: "text", value: "\n\n", phase: "reply" });
  assert.equal(run.sent.filter((one) => one.op === "chat.delete").length, 0, "the step message stays");

  await run.fire("model.settled", {});
  assert.equal(run.opened().length, 1, "the next refresh updates it instead of opening another");
});

test("a reply that arrives without deltas still lands in the step message", async () => {
  const run = harness();
  await run.fire("model.settled", {});
  const ts = "1700000000.00021";

  const before = run.nexts();
  await run.fire("content.completed", {
    partId: "p-reply",
    kind: "text",
    value: "df says the disk is fine. all good, nothing to do.",
    phase: "reply",
  });

  const stops = run.sent.filter((one) => one.op === "chat.stopStream");
  assert.equal(stops.length, 1, "the one message is stopped with the reply and the finished row");
  assert.equal(stops[0]!.body.ts, ts);
  assert.match(JSON.stringify(stops[0]!.body.chunks ?? stops[0]!.body), /disk is fine/);
  assert.equal(run.opened().length, 1);
  assert.equal(run.nexts(), before, "eve posts nothing of its own: the reply is already in the message");
});

test("a model event after the reply went out opens nothing new", async () => {
  const run = harness();
  await run.fire("model.settled", {});
  await run.fire("content.delta", { partId: "p-reply", kind: "text", delta: "the disk is fine.", phase: "reply" });
  await run.fire("content.completed", { partId: "p-reply", kind: "text", value: "the disk is fine.", phase: "reply" });
  assert.equal(run.opened().length, 1);
  const stopsBefore = run.sent.filter((one) => one.op === "chat.stopStream").length;

  // The last call's usage settles after the reply part, which is exactly the turn that made three.
  await run.fire("model.settled", {});
  await run.fire("turn.settled", { turnId: TURN });

  assert.equal(run.opened().length, 1, "one turn, one message");
  assert.equal(run.sent.filter((one) => one.op === "chat.stopStream").length, stopsBefore, "and one stop");
});

test("a turn that ends after losing its stream object still closes its message", async () => {
  const run = harness();
  await run.fire("model.settled", {});
  const ts = "1700000000.00021";

  // Whatever happened to the stream object, the message is open: it must not sit on "working" for ever.
  run.state.bStream = null;
  await run.fire("turn.settled", { turnId: TURN });

  const stops = run.sent.filter((one) => one.op === "chat.stopStream");
  assert.equal(stops.length, 1);
  assert.equal(stops[0]!.body.ts, ts);
  assert.equal(run.opened().length, 1);
});

test("reasoning shows as a thinking row while it streams, in the turn's one message", async () => {
  const run = harness(viewForTurn(TURN, false));
  await run.fire("content.delta", { partId: "r1", kind: "reasoning", delta: "Check the disk" });
  // Only a part's first delta names its kind; the rest are known by the part id.
  await run.fire("content.delta", { partId: "r1", delta: " first. Then the logs." });
  const opened = run.opened();
  assert.equal(opened.length, 1, "the thinking opens the turn's message");
  const thinking = run.sent
    .flatMap((one) => (one.body.chunks ?? []) as { id?: string; title?: string; status?: string; details?: string }[])
    .filter((chunk) => chunk.id === "reasoning:r1")
    .at(-1);
  assert.deepEqual([thinking?.title, thinking?.status, thinking?.details], ["Thinking", "in_progress", "Then the logs."]);

  // Completing the part hands the row over to the session view, so nothing of it is left in state.
  await run.fire("content.completed", { partId: "r1", kind: "reasoning", value: "Check the disk first.", phase: "reply" });
  assert.equal(run.state.bThinking, null);
  assert.equal(run.opened().length, 1, "still one message");
});

test("a step message near Slack's 10-minute stream limit is closed and the list carries on in a new one", async () => {
  const run = harness(viewForTurn(TURN, false));
  await run.fire("model.settled", {});
  assert.equal(run.opened().length, 1);
  const old = Date.now() - 6 * 60_000;
  run.state.bTurn.openedAt = old;
  run.state.bStream.openedAt = old;

  await run.fire("call.started", {});
  const stops = run.sent.filter((one) => one.op === "chat.stopStream");
  assert.deepEqual(
    stops.map((one) => one.body.ts),
    ["1700000000.00021"],
    "the old message is finished",
  );
  assert.equal(run.opened().length, 2, "and the steps go on in a new one");
  assert.equal(run.state.bTurn.ts, "1700000000.00022");

  // The new message counts its own time, so the next refresh appends to it instead of rotating again.
  await run.fire("call.settled", {});
  assert.equal(run.opened().length, 2);
  assert.equal(run.sent.at(-1)!.op, "chat.appendStream");
  assert.equal(run.sent.at(-1)!.body.ts, "1700000000.00022");
});

test("a reply past Slack's 12,000-character stream limit carries on in a new message, once", async () => {
  const run = harness();
  const first = "here is the long answer.\n";
  const long = "x".repeat(10_980);
  await run.fire("content.delta", { partId: "p", kind: "text", delta: first, phase: "reply" });
  assert.equal(run.opened().length, 1);

  run.state.bStream.lastAt = 0;
  await run.fire("content.delta", { partId: "p", delta: long });
  assert.deepEqual(
    run.sent.filter((one) => one.op === "chat.stopStream").map((one) => one.body.ts),
    ["1700000000.00021"],
  );
  assert.equal(run.opened().length, 2);
  assert.equal(JSON.stringify(run.opened()[1]!.body).includes(first), false, "the new message starts with the unseen text only");
  assert.ok(JSON.stringify(run.opened()[1]!.body).includes(long));

  // The new message measures only its own text: a small delta appends, it doesn't rotate again.
  run.state.bStream.lastAt = 0;
  await run.fire("content.delta", { partId: "p", delta: " done." });
  assert.equal(run.opened().length, 2);
  assert.equal(run.sent.at(-1)!.op, "chat.appendStream");

  await run.fire("content.completed", { partId: "p", kind: "text", value: `${first}${long} done.`, phase: "reply" });
  const last = run.sent.at(-1)!;
  assert.equal(last.op, "chat.stopStream", "the reply ends in its own message, without rewriting it");
  assert.equal(last.body.ts, "1700000000.00022");
  assert.equal(run.sent.filter((one) => one.op === "chat.update").length, 0);
});
