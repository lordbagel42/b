// The steps card's Slack lifecycle, driven through the real refreshSteps against a stub Slack
// request: no network, and no database (rememberPost no-ops while POSTGRES_URL is unset, so it is
// cleared here and restored afterwards). Session views are built with eve's own foldEvents over
// fabricated facts for one turn at a time.
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { emptySessionView, foldEvents, type SessionView } from "eve/events";

import { refreshSteps, type StepsState } from "../agent/lib/steps-card.ts";

const hadPostgresUrl = "POSTGRES_URL" in process.env;
const postgresUrl = process.env.POSTGRES_URL;
delete process.env.POSTGRES_URL;
after(() => {
  if (hadPostgresUrl) process.env.POSTGRES_URL = postgresUrl;
  else delete process.env.POSTGRES_URL;
});

const THREAD_TS = "1700000000.000100";
const T0 = Date.UTC(2026, 11, 12, 0, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/** A settled turn's view: a model run, optionally one satellite_exec call, then turn.settled. */
function viewForTurn(turnId: string, withCall: boolean, start = 0): SessionView {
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
  if (withCall) {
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
  events.push(ev("turn.settled", { turnId, outcome: "completed" }, start + 12, { turnId }));
  return foldEvents(emptySessionView(), events as any);
}

type SlackCall = { op: string; body: any };

function stubSlack(behavior: "ok" | "fail" | "throw" = "ok") {
  const calls: SlackCall[] = [];
  let posts = 0;
  const request = async (op: string, body: unknown) => {
    calls.push({ op, body });
    if (behavior === "fail") return { ok: false, error: "missing_scope" };
    if (behavior === "throw") throw new Error("network down");
    if (op === "chat.postMessage") {
      posts += 1;
      return { ok: true, ts: `1700000000.0002${String(posts).padStart(2, "0")}` };
    }
    return { ok: true };
  };
  return { calls, slack: { channelId: "C123", threadTs: THREAD_TS, request } };
}

type CardState = { steps?: StepsState | null; replyThreadTs?: string | null };

async function capturedWarnings(run: () => Promise<void>): Promise<unknown[][]> {
  const original = console.warn;
  const lines: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args);
  };
  try {
    await run();
  } finally {
    console.warn = original;
  }
  return lines;
}

test("a turn with only model and reply rows posts nothing", async () => {
  const { calls, slack } = stubSlack();
  const state: CardState = {};
  await refreshSteps({ slack, state, view: viewForTurn("turn-1", false), turnId: "turn-1", force: true });
  assert.deepEqual(calls, []);
  assert.equal(state.steps, undefined);
});

test("a turn with a tool call posts one plan block into the thread and stores its ts", async () => {
  const { calls, slack } = stubSlack();
  const state: CardState = {};
  await refreshSteps({ slack, state, view: viewForTurn("turn-1", true), turnId: "turn-1" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "chat.postMessage");
  const body = calls[0].body;
  assert.equal(body.channel, "C123");
  assert.equal(body.thread_ts, THREAD_TS);
  assert.equal(body.unfurl_links, false);
  assert.equal(body.unfurl_media, false);
  assert.equal(body.text, "3 steps · done in 12s");
  assert.equal(body.blocks.length, 1);
  assert.equal(body.blocks[0].type, "plan");
  assert.equal(body.blocks[0].title, body.text);
  assert.deepEqual(body.blocks[0].tasks.map((task: any) => task.task_id), ["model", "call-turn-1", "reply"]);
  assert.deepEqual(body.blocks[0].tasks.map((task: any) => task.type), ["task_card", "task_card", "task_card"]);
  assert.equal(body.blocks[0].tasks[1].title, "Running a command on a Satellite: df -h");
  assert.equal(body.blocks[0].tasks[1].output.elements[0].elements[0].text, "Done in 3s · exit 0 · all good");

  assert.equal(state.steps?.ts, "1700000000.000201");
  assert.equal(state.steps?.posted, true);
  assert.equal(state.steps?.turnId, "turn-1");
});

test("the next refresh updates the posted card in place, throttled unless forced", async () => {
  const { calls, slack } = stubSlack();
  const state: CardState = {};
  const view = viewForTurn("turn-1", true);

  await refreshSteps({ slack, state, view, turnId: "turn-1" });
  assert.deepEqual(calls.map((c) => c.op), ["chat.postMessage"]);
  const ts = state.steps?.ts;
  assert.ok(ts);

  // Inside the 1.2s throttle window an unforced refresh does nothing.
  await refreshSteps({ slack, state, view, turnId: "turn-1" });
  assert.deepEqual(calls.map((c) => c.op), ["chat.postMessage"]);

  await refreshSteps({ slack, state, view, turnId: "turn-1", force: true });
  assert.deepEqual(calls.map((c) => c.op), ["chat.postMessage", "chat.update"]);
  assert.equal(calls[1].body.channel, "C123");
  assert.equal(calls[1].body.ts, ts);
  assert.equal(calls[1].body.blocks[0].type, "plan");
  assert.equal(state.steps?.ts, ts);
});

test("a new turn in the same state posts a fresh message instead of editing the old one", async () => {
  const { calls, slack } = stubSlack();
  const state: CardState = {};

  await refreshSteps({ slack, state, view: viewForTurn("turn-1", true), turnId: "turn-1", force: true });
  const firstTs = state.steps?.ts;
  assert.ok(firstTs);

  await refreshSteps({ slack, state, view: viewForTurn("turn-2", true, 100), turnId: "turn-2", force: true });
  assert.deepEqual(calls.map((c) => c.op), ["chat.postMessage", "chat.postMessage"]);
  assert.equal(calls[1].body.thread_ts, THREAD_TS);
  assert.notEqual(state.steps?.ts, firstTs);
  assert.equal(state.steps?.ts, "1700000000.000202");
  assert.equal(state.steps?.turnId, "turn-2");
});

test("a failing first post logs, turns the card off, and never throws", async () => {
  for (const behavior of ["fail", "throw"] as const) {
    const { calls, slack } = stubSlack(behavior);
    const state: CardState = {};
    const view = viewForTurn("turn-1", true);

    const warnings = await capturedWarnings(async () => {
      await refreshSteps({ slack, state, view, turnId: "turn-1", force: true });
    });
    assert.ok(warnings.flat().join(" ").includes("[steps]"), behavior);
    assert.equal(state.steps?.ts, null, behavior);
    assert.equal(state.steps?.lastAt, 0, behavior);
    assert.equal(state.steps?.off, true, behavior);

    const seen = calls.length;
    await capturedWarnings(async () => {
      await refreshSteps({ slack, state, view, turnId: "turn-1", force: true });
    });
    assert.equal(calls.length, seen, `${behavior}: a later refresh does nothing`);
  }
});

test("B_STEPS_CARD=0 posts nothing", async () => {
  const original = process.env.B_STEPS_CARD;
  process.env.B_STEPS_CARD = "0";
  try {
    const { calls, slack } = stubSlack();
    const state: CardState = {};
    await refreshSteps({ slack, state, view: viewForTurn("turn-1", true), turnId: "turn-1", force: true });
    assert.deepEqual(calls, []);
    assert.equal(state.steps, undefined);
  } finally {
    if (original === undefined) delete process.env.B_STEPS_CARD;
    else process.env.B_STEPS_CARD = original;
  }
});
