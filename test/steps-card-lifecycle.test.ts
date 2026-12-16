// The one-message lifecycle for a turn's steps: the real lib code against a stub Slack request, so
// the wire format (chunk mode, plan_update, task_update, the stop that carries the tail and the
// tokens) is checked without network. Session views are built with eve's own foldEvents over
// fabricated facts, so the token line is computed from real usage facts, not from a fixture.
import assert from "node:assert/strict";
import { test } from "node:test";

import { emptySessionView, foldEvents, type SessionView } from "eve/events";

import { planChunks, turnPlan } from "../agent/lib/cards/steps-card.ts";
import {
  appendReplyText,
  appendSteps,
  finishedReplyBody,
  startReplyStream,
  startStepsStream,
  stopReplyStream,
  type StreamPlan,
} from "../agent/lib/cards/steps-stream.ts";

const T0 = Date.UTC(2026, 11, 12, 0, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** One settled turn: a model run that used a tool (optionally) and spent tokens (optionally). */
function viewForTurn(
  turnId: string,
  options: { call?: boolean; usage?: boolean; start?: number } = {},
): SessionView {
  const { call = true, usage = true, start = 0 } = options;
  let line = 0;
  const ev = (type: string, data: unknown, seconds: number, scope: Record<string, string> = {}) => ({
    type,
    data,
    scope,
    meta: { position: { line: line++, index: 0 }, at: at(seconds), endOfLine: true },
  });
  const runId = `run-${turnId}`;
  const callId = `call-${turnId}`;
  const events = [
    ev("session.started", {}, start),
    ev("turn.started", { turnId, cause: { deliveryId: "d1" }, follows: null }, start, { turnId }),
    ev("model.requested", { runId, owner: { turnId } }, start + 1, { turnId, runId }),
    ev("model.started", { runId, modelId: "test/model-1", attempt: 0 }, start + 1, { turnId, runId }),
  ];
  if (call) {
    events.push(
      ev(
        "call.requested",
        {
          callId,
          owner: { runId },
          capability: { kind: "tool", name: "satellite_exec", label: "Run df -h" },
          input: { command: "df -h" },
        },
        start + 2,
        { turnId, runId },
      ),
      ev("call.started", { callId }, start + 2, { turnId, runId }),
      ev("call.settled", { callId, outcome: "completed", output: { exitCode: 0, stdout: "all good" } }, start + 5, { turnId, runId }),
    );
  }
  if (usage) {
    events.push(ev("usage.recorded", { owner: { runId }, kind: "model", usage: { inputTokens: 12_300, outputTokens: 812 } }, start + 11, { turnId, runId }));
  }
  events.push(ev("model.settled", { runId, outcome: "completed", finishReason: "stop" }, start + 11, { turnId, runId }));
  events.push(ev("turn.settled", { turnId, outcome: "completed" }, start + 12, { turnId }));
  return foldEvents(emptySessionView(), events as never);
}

type Sent = { op: string; body: Record<string, any> };
/** A stub Slack: records every call, and refuses the ops named in `refuse`. */
function stubSlack(refuse: Record<string, string> = {}) {
  const sent: Sent[] = [];
  let messages = 0;
  const request = async (op: string, body: unknown) => {
    sent.push({ op, body: body as Record<string, any> });
    const error = refuse[op];
    if (error) {
      // A refusal is once per op name per stub, like Slack refusing a capability rather than a call.
      delete refuse[op];
      return { ok: false, error };
    }
    if (op === "chat.startStream" || op === "chat.postMessage") {
      messages += 1;
      return { ok: true, ts: `1700000000.0002${String(messages).padStart(2, "0")}` };
    }
    return { ok: true };
  };
  return { sent, request };
}

const plan = (view: SessionView, turnId: string): StreamPlan => turnPlan(view, turnId, { final: true }) as StreamPlan;

/** The same plan while the turn is still working, as the live row renders it. */
const livePlan = (view: SessionView, turnId: string): StreamPlan => turnPlan(view, turnId) as StreamPlan;

/**
 * A turn caught in the middle: one model call finished and billed its tokens, its tool call done, and
 * the next call still running. This is the state a refresh on `model.settled` sees.
 */
function viewMidTurn(turnId: string, options: { usage?: boolean } = {}): SessionView {
  const { usage = true } = options;
  let line = 0;
  const ev = (type: string, data: unknown, seconds: number, scope: Record<string, string> = {}) => ({
    type,
    data,
    scope,
    meta: { position: { line: line++, index: 0 }, at: at(seconds), endOfLine: true },
  });
  const first = `run-${turnId}-1`;
  const second = `run-${turnId}-2`;
  const done = `call-${turnId}`;
  const running = `call-${turnId}-2`;
  const events = [
    ev("session.started", {}, 0),
    ev("turn.started", { turnId, cause: { deliveryId: "d1" }, follows: null }, 0, { turnId }),
    ev("model.requested", { runId: first, owner: { turnId } }, 1, { turnId, runId: first }),
    ev("model.started", { runId: first, modelId: "test/model-1", attempt: 0 }, 1, { turnId, runId: first }),
    ev(
      "call.requested",
      {
        callId: done,
        owner: { runId: first },
        capability: { kind: "tool", name: "satellite_exec", label: "Run df -h" },
        input: { command: "df -h" },
      },
      2,
      { turnId, runId: first },
    ),
    ev("call.started", { callId: done }, 2, { turnId, runId: first }),
    ev("call.settled", { callId: done, outcome: "completed", output: { exitCode: 0, stdout: "all good" } }, 5, { turnId, runId: first }),
    ...(usage
      ? [ev("usage.recorded", { owner: { runId: first }, kind: "model", usage: { inputTokens: 5000, outputTokens: 120 } }, 6, { turnId, runId: first })]
      : []),
    ev("model.settled", { runId: first, outcome: "completed", finishReason: "tool-calls" }, 6, { turnId, runId: first }),
    ev("model.requested", { runId: second, owner: { turnId } }, 7, { turnId, runId: second }),
    ev("model.started", { runId: second, modelId: "test/model-1", attempt: 0 }, 7, { turnId, runId: second }),
    ev(
      "call.requested",
      {
        callId: running,
        owner: { runId: second },
        capability: { kind: "tool", name: "slack_read", label: "Read the thread" },
        input: { channel: "C123" },
      },
      8,
      { turnId, runId: second },
    ),
    ev("call.started", { callId: running }, 8, { turnId, runId: second }),
  ];
  return foldEvents(emptySessionView(), events as never);
}

test("a reply opens in chunk mode so the same message can take steps later", async () => {
  const { sent, request } = stubSlack();
  const started = await startReplyStream({
    request,
    channel: "C123",
    threadTs: "1700000000.000100",
    text: "here you go",
    mode: "chunks",
    recipientUserId: "U08R4KDL6UF",
  });
  assert.deepEqual(started, { ts: "1700000000.000201", chunks: true, mode: "chunks" });
  const body = sent[0].body;
  assert.deepEqual(body.chunks, [{ type: "markdown_text", text: "here you go" }]);
  assert.ok(!("markdown_text" in body), "Slack refuses a request with both markdown_text and chunks");
  assert.equal(body.thread_ts, "1700000000.000100");
  assert.equal(body.recipient_user_id, "U08R4KDL6UF");
  // Slack's default is `timeline`, which spreads each task out as its own card instead of the
  // collapsible "N steps" row, so the mode has to be asked for when the stream opens.
  assert.equal(body.task_display_mode, "plan");
});

test("a workspace that refuses chunks still gets its reply, as plain markdown, and blocks for steps", async () => {
  const { sent, request } = stubSlack({ "chat.startStream": "invalid_chunks" });
  const started = await startReplyStream({ request, channel: "C123", threadTs: "1700000000.000100", text: "hello there", mode: "chunks" });
  assert.deepEqual(started, { ts: "1700000000.000201", chunks: false, mode: "blocks" });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].body.chunks, [{ type: "markdown_text", text: "hello there" }]);
  assert.equal(sent[1].body.markdown_text, "hello there");
  assert.ok(!("chunks" in sent[1].body));
  assert.ok(!("task_display_mode" in sent[1].body), "a markdown stream renders no task chunks");
});

test("a session that gave up on steps opens a plain stream and stays that way", async () => {
  const { sent, request } = stubSlack();
  const started = await startReplyStream({ request, channel: "C123", threadTs: "1700000000.000100", text: "plain", mode: "off" });
  assert.deepEqual(started, { ts: "1700000000.000201", chunks: false, mode: "off" });
  assert.equal(sent[0].body.markdown_text, "plain");
});

test("text appends follow the mode the stream opened in", async () => {
  const { sent, request } = stubSlack();
  await appendReplyText({ request, channel: "C123", ts: "1.1", text: "more", chunks: true });
  await appendReplyText({ request, channel: "C123", ts: "1.1", text: "more", chunks: false });
  assert.deepEqual(sent[0].body.chunks, [{ type: "markdown_text", text: "more" }]);
  assert.equal(sent[1].body.markdown_text, "more");
  assert.ok(!("chunks" in sent[1].body));
  assert.ok(!("task_display_mode" in sent[1].body), "a markdown stream renders no task chunks");
});

test("a thread reply opens on the step list, before any reply text exists", async () => {
  const { sent, request } = stubSlack();
  const view = viewForTurn("turn-1");
  const opened = await startStepsStream({
    request,
    channel: "C123",
    threadTs: "1700000000.000100",
    plan: plan(view, "turn-1"),
    recipientUserId: "U08R4KDL6UF",
    recipientTeamId: "T123",
  });
  assert.equal(opened.ts, "1700000000.000201");
  const body = sent[0].body;
  assert.ok(!("markdown_text" in body && body.markdown_text), "the message opens with no text of its own");
  assert.deepEqual(body.chunks[0], { type: "plan_update", title: "3 steps · done in 12s · 12.3k in / 812 out / 81 tok/s" });
  assert.deepEqual(
    body.chunks.slice(1).map((chunk: any) => [chunk.type, chunk.id, chunk.status, chunk.title]),
    [
      ["task_update", "model", "complete", "Model: test/model-1"],
      ["task_update", "call-turn-1", "complete", "Running a command on a Satellite: df -h"],
      ["task_update", "reply", "complete", "Responding"],
    ],
  );
  assert.equal(body.recipient_user_id, "U08R4KDL6UF");
  assert.equal(body.recipient_team_id, "T123");
});

test("live steps rewrite the collapsed row and settle each row under it", async () => {
  const { sent, request } = stubSlack();
  const view = viewForTurn("turn-1");
  const taken = await appendSteps({ request, channel: "C123", ts: "1.1", plan: plan(view, "turn-1") });
  assert.equal(taken, true);
  const chunks = sent[0].body.chunks;
  assert.equal(chunks[0].type, "plan_update");
  assert.match(chunks[0].title, /^3 steps · done in 12s/);
  // Chunk rows carry strings where blocks carry rich text: Slack takes a task_update's details and
  // output as plain text.
  const call = chunks.find((chunk: any) => chunk.id === "call-turn-1");
  assert.equal(call.details, '{"command":"df -h"}');
  assert.equal(call.output, "Done in 3s · exit 0 · all good");
  assert.ok(!("blocks" in sent[0].body));
});

test("the stop carries the rest of the reply and the finished list with its tokens", async () => {
  const { sent, request } = stubSlack();
  const view = viewForTurn("turn-1");
  await stopReplyStream({ request, channel: "C123", ts: "1.1", chunks: true, tail: " the rest", plan: plan(view, "turn-1") });
  const body = sent[0].body;
  assert.equal(sent[0].op, "chat.stopStream");
  assert.deepEqual(body.chunks[0], { type: "markdown_text", text: " the rest" });
  assert.deepEqual(body.chunks[1], { type: "plan_update", title: "3 steps · done in 12s · 12.3k in / 812 out / 81 tok/s" });
  assert.equal(body.chunks.length, 5);
  assert.ok(!("markdown_text" in body));
});

test("a plain markdown stream gets the same list as a plan block when it stops", async () => {
  const { sent, request } = stubSlack();
  const view = viewForTurn("turn-1");
  await stopReplyStream({ request, channel: "C123", ts: "1.1", chunks: false, tail: " the rest", plan: plan(view, "turn-1") });
  const body = sent[0].body;
  assert.equal(body.markdown_text, " the rest");
  assert.equal(body.blocks.length, 1);
  assert.equal(body.blocks[0].type, "plan");
  assert.equal(body.blocks[0].title, "3 steps · done in 12s · 12.3k in / 812 out / 81 tok/s");
  assert.equal(body.blocks[0].tasks.length, 3);
  assert.equal(body.blocks[0].tasks[1].details.type, "rich_text");
});

test("a stop with nothing to add still ends the stream, and one with no plan leaves steps out", async () => {
  const { sent, request } = stubSlack();
  await stopReplyStream({ request, channel: "C123", ts: "1.1", chunks: true });
  assert.deepEqual(sent[0].body, { channel: "C123", ts: "1.1" });
});

test("a top-level DM gets the list as blocks on its last update", () => {
  const view = viewForTurn("turn-1");
  const body = finishedReplyBody({ text: "the whole reply", plan: plan(view, "turn-1") }) as {
    markdown_text?: string;
    text?: string;
    blocks?: { type: string }[];
  };
  // markdown_text cannot travel with blocks (markdown_text_conflict), so the reply is a section.
  assert.ok(!("markdown_text" in body));
  assert.equal(body.text, "the whole reply");
  assert.equal(body.blocks?.[0].type, "plan");
  assert.equal(body.blocks?.[1].type, "section");
  assert.equal(finishedReplyBody({ text: "plain reply" }).markdown_text, "plain reply");
});

test("a turn with no calls has no plan at all, so no reply grows a step list", () => {
  const view = viewForTurn("turn-1", { call: false });
  assert.equal(turnPlan(view, "turn-1", { final: true }), undefined);
});

test("a refused step append reports false and never throws into the reply", async () => {
  const { request } = stubSlack({ "chat.appendStream": "invalid_chunks" });
  const view = viewForTurn("turn-1");
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    assert.equal(await appendSteps({ request, channel: "C123", ts: "1.1", plan: plan(view, "turn-1") }), false);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /step chunks/);
});

test("tokens are a turn's own: a second turn starts counting again", async () => {
  const first = plan(viewForTurn("turn-1"), "turn-1");
  const second = plan(viewForTurn("turn-2", { start: 100 }), "turn-2");
  assert.equal(first.tokens?.output, 812);
  assert.equal(second.tokens?.output, 812);
  assert.equal(first.timing.ms, 12_000);
  assert.equal(second.timing.ms, 12_000);
});

test("a turn still working shows the tokens its finished calls spent, marked as so far", () => {
  const view = viewMidTurn("turn-1");
  const live = livePlan(view, "turn-1");
  assert.equal(live.timing.running, true);
  // Only the first model call has settled, so only its tokens are in yet: 120 over 5s of generation.
  assert.deepEqual(live.tokens, { input: 5000, output: 120, perSecond: 24 });
  const chunks = planChunks(live.steps, live.timing, live.tokens);
  assert.match(chunks[0].title, /^4 steps · working · \d+m \d+s · 5k in \/ 120 out so far \/ 24 tok\/s$/);
  const statuses = chunks.slice(1).map((chunk) => [chunk.id, chunk.status]);
  assert.deepEqual(statuses, [
    ["model", "complete"],
    ["call-turn-1", "complete"],
    ["call-turn-1-2", "in_progress"],
    ["reply", "in_progress"],
  ]);
});

test("the live row counts up on each model call, and the finish reads exactly as before", async () => {
  const mid = viewMidTurn("turn-1");
  const before = livePlan(mid, "turn-1");
  const settled = plan(viewForTurn("turn-1"), "turn-1");
  assert.equal(before.tokens?.output, 120);
  assert.equal(settled.tokens?.output, 812);
  assert.ok(before.tokens!.input < settled.tokens!.input);
  assert.match(planChunks(before.steps, before.timing, before.tokens)[0].title, / so far /);
  // The end of the stream: running is forced false, so no "so far", and the same line as today.
  assert.equal(planChunks(settled.steps, settled.timing, settled.tokens)[0].title, "3 steps · done in 12s · 12.3k in / 812 out / 81 tok/s");
});

test("a turn whose usage can't be read still shows its row, without numbers", async () => {
  const { sent, request } = stubSlack();
  const visible = livePlan(viewMidTurn("turn-1"), "turn-1");
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    // eve reports no usage for a turn before any call has settled: the row renders, numbers and all
    // of the token read simply absent.
    const fresh = livePlan(viewMidTurn("turn-1", { usage: false }), "turn-1");
    assert.equal(fresh.tokens, undefined);
    const taken = await appendSteps({ request, channel: "C123", ts: "1.1", plan: fresh });
    assert.equal(taken, true);
  } finally {
    console.warn = original;
  }
  assert.deepEqual(warnings, []);
  assert.equal(sent[0].op, "chat.appendStream");
  assert.match(sent[0].body.chunks[0].title, /^4 steps · working · \d+m \d+s$/);
  assert.equal(sent[0].body.chunks.length, 5, "the title and its four rows still go out");
  assert.ok(visible.tokens !== undefined);
});
