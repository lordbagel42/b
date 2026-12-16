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

test("satellite jobs acknowledge the goal on the card and replace it with the command outcome", () => {
  const job = {
    name: "satellite_job",
    taskId: "job1",
    callId: "call1",
    state: "running",
    input: { satellite: "pi", purpose: "rebuilding the firmware", command: "set -eu\ncd /PRIVATE && make build PRIVATE" },
  };
  const render = (calls: unknown[], audience = "private") =>
    nativeStreaming.taskCard!({ calls, audience } as never, (card) => ({
      text: card.calls.map((call) => call.name).join(","),
      blocks: [{ type: "task_card", block_id: "stable" }],
    }))!;
  const start = render([job]);
  assert.equal(start.blocks[0].block_id, "stable");
  assert.deepEqual(start.blocks[0].text, { type: "plain_text", text: "I’m rebuilding the firmware." });
  assert.match(start.text, /pi · make build · Running/);
  assert.doesNotMatch(JSON.stringify(render([job], "public")), /firmware|PRIVATE/);
  const failed = { ...job, state: "completed", output: { exitCode: 2, stderr: "PRIVATE" } };
  const mixed = render([failed, { ...job, name: "workers", taskId: "other" }]);
  assert.match(mixed.text, /Failed: rebuilding the firmware\npi · make build · Exit 2/);
  assert.match(mixed.text, /\nworkers$/);
  assert.doesNotMatch(JSON.stringify(mixed), /PRIVATE/);
  assert.match(render([{ ...failed, output: { exitCode: 0 } }]).text, /Done: rebuilding the firmware/);
});

const TURN = "turn-1";
const T0 = Date.UTC(2026, 11, 12, 0, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** A turn with one tool call and its tokens, so the step plan has a row to rewrite. */
function viewForTurn(turnId = TURN): SessionView {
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
    ev("model.settled", { runId, outcome: "completed", finishReason: "stop" }, 11, { turnId, runId }),
    ev("turn.settled", { turnId, outcome: "completed" }, 12, { turnId }),
  ] as never);
}

type Sent = { op: string; body: Record<string, any> };

/** A stub Slack that records every call and hands out a new ts for each message it opens. */
function harness(rejectAppend = false, dm?: { via?: string }, failing: string[] = []) {
  const sent: Sent[] = [];
  let messages = 0;
  const request = async (op: string, body: unknown) => {
    sent.push({ op, body: body as Record<string, any> });
    if (rejectAppend && op === "chat.appendStream") throw new Error("rate limited");
    if (failing.includes(op)) throw new Error(`${op} refused`);
    if (op === "chat.startStream" || op === "chat.postMessage") {
      messages += 1;
      return { ok: true, ts: `1700000000.0002${messages}` };
    }
    return { ok: true };
  };
  // `stepsMode` starts undefined, as it does on a channel state eve has just built.
  const state: Record<string, any> = {};
  // A top-level DM has no thread to stream into, and its turns carry the sender's Slack auth.
  const channel = { slack: { channelId: dm ? "D1" : "C1", threadTs: dm ? "" : "1.0", request }, state };
  const auth = { current: { authenticator: "slack", attributes: { role: "owner", ...(dm?.via && { via: dm.via }) } } };
  let nexts = 0;
  const ipc: Record<string, unknown> = { channel, view: viewForTurn(), session: { id: "s1", auth } };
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

test("successive deltas stream the first sentence before completion and keep the same message", async () => {
  const run = harness();
  await run.fire("turn.started", {});
  const part = { partId: "reply", kind: "text", phase: "reply" };
  for (const delta of ["The disk ", "is fine."]) await run.fire("content.delta", { ...part, delta });
  assert.equal(run.opened().length, 1);
  assert.match(JSON.stringify(run.opened()[0].body), /The disk is fine\./);
  assert.ok(run.state.replyClock.first);
  for (const delta of [" Next", " check."]) await run.fire("content.delta", { ...part, delta });
  await run.fire("content.completed", { ...part, value: "The disk is fine. Next check." });
  assert.equal(run.opened().length, 1);
  assert.match(JSON.stringify(run.stopped()[0].body), / Next check\./);
});

test("a decimal point alone doesn't trigger a notification", async () => {
  const run = harness();
  const part = { partId: "reply", kind: "text" };
  await run.fire("content.delta", { ...part, delta: "The total is 12." });
  assert.equal(run.opened().length, 0);
  await run.fire("content.delta", { ...part, delta: "50 now!" });
  assert.equal(run.opened().length, 1);
});

test("provisional narration leaves the same message and timer available for the answer", async () => {
  const run = harness();
  await run.fire("turn.started", {});
  await run.fire("model.settled", {});
  const part = { partId: "checking", kind: "text" };
  for (const delta of ["Let me ", "check. "]) await run.fire("content.delta", { ...part, delta });
  await run.fire("content.completed", { ...part, phase: "narration", value: "Let me check. " });
  assert.equal(run.state.replyClock.first, undefined);
  assert.equal(run.stopped().length, 0);
  await run.fire("content.completed", { partId: "answer", kind: "text", phase: "reply", value: "All clear." });
  assert.equal(run.opened().length, 1);
  assert.equal(run.sent.at(-1)?.body.markdown_text, "All clear.");
  assert.ok(run.state.replyClock.first);
});

test("a top-level DM keeps b's heads-up as its own message with the steps, and the answer posts fresh", async () => {
  const run = harness(false, {});
  await run.fire("turn.started", {});
  const narration = { partId: "checking", kind: "text" };
  // Too short to stream on its own: before, it only reached a thread status a DM doesn't have.
  await run.fire("content.delta", { ...narration, delta: "on it, reading the commits" });
  await run.fire("content.completed", { ...narration, phase: "narration", value: "on it, reading the commits" });
  assert.equal(run.opened().length, 1);
  const ack = "1700000000.00021";
  assert.match(JSON.stringify(run.sent.findLast(({ body }) => body.ts === ack)?.body.blocks), /"type":"plan"/);

  await run.fire("content.delta", { partId: "answer", kind: "text", delta: "All clear. " });
  await run.fire("content.completed", { partId: "answer", kind: "text", phase: "reply", value: "All clear. Nothing to fix." });
  assert.equal(run.opened().length, 2, "the answer is a new message, so it notifies");
  const answer = run.sent.findLast(({ body }) => body.ts !== ack && body.ts)!.body;
  assert.equal(answer.blocks, undefined, "the steps stay on the heads-up");
  assert.match(JSON.stringify(answer), /Nothing to fix\./);

  await run.fire("turn.settled", { turnId: TURN, outcome: "completed" });
  const settled = run.sent.at(-1)!.body;
  assert.equal(settled.ts, ack);
  assert.match(JSON.stringify(settled.blocks), /on it, reading the commits/);
});

test("a person's top-level DM turn that goes quiet into a second tool call gets a heads-up, once", async () => {
  const call = (callId: string, name = "slack_read") => ({ callId, owner: { runId: "r" }, capability: { kind: "tool", name } });
  for (const [via, replied, expected] of [
    [undefined, false, 1],
    ["events", false, 0],
    // "started a job, ~5 min" goes out while the turn waits on it; an "on it" after that is noise.
    [undefined, true, 0],
  ] as const) {
    const run = harness(false, { via });
    await run.fire("turn.started", {});
    await run.fire("call.requested", call("think", "think"));
    await run.fire("call.requested", call("one"));
    assert.equal(run.opened().length, 0, "a single lookup stays quiet");
    if (replied) await run.fire("content.completed", { partId: "started", kind: "text", phase: "reply", value: "started it, ~5 min" });
    for (const id of ["two", "three", "four"]) await run.fire("call.requested", call(id));
    assert.equal(run.opened().length, expected, `${via ?? "owner"}${replied ? " after a reply" : ""}`);
  }
});

test("a rejected append waits for completion instead of retrying per token", async () => {
  const run = harness(true);
  await run.fire("turn.started", {});
  await run.fire("model.settled", {});
  const part = { partId: "answer", kind: "text" };
  for (const delta of ["Done. ", "All ", "clear."]) await run.fire("content.delta", { ...part, delta });
  assert.equal(run.sent.filter(({ op }) => op === "chat.appendStream").length, 1);
  assert.equal(run.state.replyClock.first, undefined);
  await run.fire("content.completed", { ...part, phase: "reply", value: "Done. All clear." });
  assert.match(JSON.stringify(run.stopped()[0].body), /Done\. All clear\./);
});

test("a split mention stays out of the acknowledged prefix", async () => {
  const run = harness();
  const part = { partId: "answer", kind: "text" };
  for (const delta of ["Done. <hn", "a>"]) await run.fire("content.delta", { ...part, delta });
  await run.fire("content.completed", { ...part, phase: "reply", value: "Done. <hna>" });
  assert.doesNotMatch(JSON.stringify(run.opened()[0].body), /<hn/);
  assert.match(JSON.stringify(run.stopped()[0].body), /@hna/);
});

test("a progress card counts as a reply only when its first text reaches Slack", async () => {
  for (const deltas of [[], ["The disk ", "is fine. Next"]]) {
    const run = harness();
    await run.fire("turn.started", {});
    await run.fire("model.settled", {});
    const part = { partId: "reply", kind: "text", phase: "reply" };
    assert.equal(run.state.replyClock.first, undefined);
    for (const delta of deltas) await run.fire("content.delta", { ...part, delta });
    if (deltas.length) assert.ok(run.state.replyClock.first);
    await run.fire("content.completed", { ...part, value: "The disk is fine. Next check." });
    assert.ok(run.state.replyClock.first);
    assert.equal(run.opened().length, 1);
  }
});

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

test("a streamed reply Slack won't finish or rewrite is dropped and handed to eve, not left half written", async () => {
  const run = harness(false, undefined, ["chat.stopStream", "chat.update"]);
  await run.fire("model.settled", {});
  const before = run.nexts();
  await run.fire("content.completed", { partId: "p-reply", kind: "text", value: "df says the disk is fine.", phase: "reply" });
  assert.deepEqual(
    run.sent.filter((one) => one.op === "chat.delete").map((one) => one.body.ts),
    ["1700000000.00021"],
  );
  assert.equal(run.nexts(), before + 1, "eve posts the reply, or its own notice that it could not");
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
