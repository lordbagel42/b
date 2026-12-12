// A turn in Slack shows its work: one message that grows while b thinks and calls tools, with a row
// per call and the reply text in it. These checks pin the shapes lib/slack-steps.ts builds and the
// calls it makes, against a fake Slack: the real API is not reachable from a test, and the workspace
// settings the streaming methods need can't be faked, so what's proven here is the protocol b sends,
// not that this workspace accepts it.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_REPLY,
  MAX_STEPS,
  body,
  clip,
  closeSteps,
  describeArgs,
  errorText,
  finish,
  finishPart,
  newFlow,
  noteStep,
  patchStep,
  pause,
  pump,
  readyToStream,
  say,
  startPart,
  think,
  thinkingStep,
  type Api,
  type Flow,
  type Target,
} from "../agent/lib/slack-steps.ts";

type Call = { op: string; body: Record<string, unknown> };

function fake() {
  const calls: Call[] = [];
  let issued = 0;
  const api: Api = async (op, body) => {
    calls.push({ op, body });
    if (op === "chat.postMessage" || op === "chat.startStream") {
      issued += 1;
      return { ok: true, ts: `1700.${issued}` };
    }
    return { ok: true };
  };
  const target: Target = { channel: "C08T6CY7S10", api, recipientUserId: "U08R4KDL6UF", recipientTeamId: "T08" };
  return { calls, target, api };
}

const thread = () => newFlow({ threadTs: "1699.0001", native: true });

// ── the argument summary a row carries ──────────────────────────────────────────────────────────

test("a call's row shows the tool's name and its key argument, not the whole input", () => {
  assert.equal(describeArgs("slack__search_tools", { query: "routes in boise" }), 'slack__search_tools(query: "routes in boise")');
  // The key argument leads, whatever order the model wrote the keys in.
  assert.equal(describeArgs("web_search", { limit: 5, query: "eve streaming" }), 'web_search(query: "eve streaming", limit: 5)');
  // No input at all is just the name.
  assert.equal(describeArgs("slack_channels", {}), "slack_channels");
  assert.equal(describeArgs("slack_channels", undefined), "slack_channels");
});

test("a row never carries a secret, by key or by shape", () => {
  assert.equal(describeArgs("http", { url: "https://x.dev", token: "hunter2" }), 'http(url: "https://x.dev", token: [redacted])');
  assert.match(describeArgs("http", { authorization: "Bearer abc" }), /authorization: \[redacted\]/);
  assert.match(describeArgs("http", { api_key: "abc" }), /api_key: \[redacted\]/);
  // A credential under an innocent key is still a credential.
  assert.match(describeArgs("http", { note: "xoxb-123456789012-abcdefghijkl" }), /note: \[redacted\]/);
  assert.match(describeArgs("http", { note: "sk-abcdefghijklmnopqrstuvwx" }), /note: \[redacted\]/);
});

test("long values, arrays and objects are cut down instead of dumped", () => {
  const long = "a".repeat(400);
  const shown = describeArgs("edit", { path: "/tmp/x", text: long });
  assert.ok(shown.length <= 140, shown);
  assert.match(shown, /text: "a+…"/);
  assert.equal(describeArgs("edit", { path: "/tmp/x", files: [1, 2, 3] }), 'edit(path: "/tmp/x", files: [3 items])');
  assert.equal(describeArgs("edit", { path: "/tmp/x", meta: { a: 1 } }), 'edit(path: "/tmp/x", meta: {…})');
  assert.equal(clip("  two\nlines  ", 40), "two lines");
  assert.equal(clip("abcdef", 4), "abc…");
});

test("a failed call says why, in one short line", () => {
  assert.equal(errorText({ message: "  slack said no\nand more  " }), "slack said no and more");
  assert.equal(errorText(undefined), "failed");
  assert.ok(errorText({ message: "x".repeat(500) }).length <= 160);
});

// ── steps ───────────────────────────────────────────────────────────────────────────────────────

test("a step opens in progress and settles to complete, as chunks for one id", () => {
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress", details: 'slack__search_tools(query: "x")' });
  assert.deepEqual(flow.pending, [
    { type: "task_update", id: "c1", title: "Search tools", status: "in_progress", details: 'slack__search_tools(query: "x")' },
  ]);
  assert.equal(patchStep(flow, "c1", { status: "complete" }), true);
  assert.deepEqual(flow.pending.at(-1), { type: "task_update", id: "c1", title: "Search tools", status: "complete", details: 'slack__search_tools(query: "x")' });
  // A call that never got a row (a helper inside a task) is not invented.
  assert.equal(patchStep(flow, "nope", { status: "complete" }), false);
});

test("a failure lands on the row as an error with its reason", () => {
  const flow = thread();
  noteStep(flow, { id: "c1", title: "On satellite", status: "in_progress" });
  patchStep(flow, "c1", { status: "error", output: errorText({ message: "docker: not running" }) });
  assert.deepEqual(flow.pending.at(-1), { type: "task_update", id: "c1", title: "On satellite", status: "error", output: "docker: not running" });
});

test("thinking is one row, its details the latest line of it", () => {
  const flow = thread();
  thinkingStep(flow, "p1", "The user wants the routes.\nI should check the file");
  assert.deepEqual(flow.steps[0], { id: "t:p1", title: "Thinking", status: "in_progress", details: "The user wants the routes. I should check the file" });
  thinkingStep(flow, "p1", "The user wants the routes.\nI checked the file, it has three", true);
  assert.deepEqual(flow.steps[0], { id: "t:p1", title: "Thought", status: "complete", details: "The user wants the routes." });
  assert.equal(flow.steps.length, 1);
});

test("a turn with too many calls folds the rest instead of blowing Slack's 50-task limit", () => {
  const flow = thread();
  for (let n = 0; n < MAX_STEPS; n += 1) noteStep(flow, { id: `c${n}`, title: "T", status: "in_progress" });
  assert.equal(flow.steps.length, MAX_STEPS);
  noteStep(flow, { id: "over", title: "T", status: "in_progress" });
  assert.equal(flow.steps.length, MAX_STEPS);
  assert.equal(flow.folded, 1);
  assert.deepEqual(flow.pending.at(-1), { type: "task_update", id: "folded", title: "1 more steps", status: "in_progress" });
});

test("a turn that ends mid-call admits it instead of leaving rows spinning", () => {
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "complete" });
  noteStep(flow, { id: "c2", title: "On satellite", status: "in_progress" });
  closeSteps(flow);
  assert.equal(flow.steps[1].status, "error");
  assert.equal(flow.steps[1].output, "didn't finish");
  assert.equal(flow.steps[0].status, "complete");
});

test("the message's text is every finished part, then the one streaming", () => {
  const flow = thread();
  startPart(flow, "p1");
  say(flow, "on it. ");
  startPart(flow, "p2");
  say(flow, "found it");
  assert.equal(body(flow), "on it.\n\nfound it");
  finishPart(flow, "found it, in three places.");
  assert.equal(body(flow), "on it.\n\nfound it, in three places.");
  // An empty part is not a blank paragraph.
  finishPart(flow, "…");
  assert.equal(body(flow), "on it.\n\nfound it, in three places.");
});

test("a message opens on a full sentence, not half a word", () => {
  assert.equal(readyToStream("ok"), false);
  assert.equal(readyToStream("…"), false);
  assert.equal(readyToStream("let me check"), false);
  assert.equal(readyToStream("let me check that"), false);
  assert.equal(readyToStream("let me check that."), true);
  assert.equal(readyToStream("first line\nsecond"), true);
  assert.equal(readyToStream("a".repeat(200)), true);
});

// ── what goes to Slack ─────────────────────────────────────────────────────────────────────────

test("a step opens the message before any text arrives", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress", details: "slack__search_tools(query: \"routes\")" });
  await pump(flow, target, { now: 1_000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "chat.startStream");
  assert.equal(calls[0].body.channel, "C08T6CY7S10");
  assert.equal(calls[0].body.thread_ts, "1699.0001");
  assert.equal(calls[0].body.recipient_user_id, "U08R4KDL6UF");
  assert.equal(calls[0].body.recipient_team_id, "T08");
  assert.equal(calls[0].body.task_display_mode, "timeline");
  assert.deepEqual(calls[0].body.chunks, [
    { type: "task_update", id: "c1", title: "Search tools", status: "in_progress", details: 'slack__search_tools(query: "routes")' },
  ]);
  assert.equal(flow.ts, "1700.1");
});

test("text waits for a sentence, then appends only what Slack doesn't have", async () => {
  const { calls, target } = fake();
  const flow = thread();
  startPart(flow, "p1");
  say(flow, "let me look");
  await pump(flow, target, { now: 1_000 });
  assert.equal(calls.length, 0);

  say(flow, " at that.");
  await pump(flow, target, { now: 2_000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "chat.startStream");
  assert.equal(calls[0].body.thread_ts, "1699.0001");
  assert.deepEqual(calls[0].body.chunks, [{ type: "markdown_text", text: "let me look at that." }]);

  say(flow, " Three places.");
  // Inside the interval nothing goes out.
  await pump(flow, target, { now: 2_500 });
  assert.equal(calls.length, 1);
  await pump(flow, target, { now: 3_000 });
  assert.equal(calls[1].op, "chat.appendStream");
  assert.equal(calls[1].body.ts, "1700.1");
  assert.deepEqual(calls[1].body.chunks, [{ type: "markdown_text", text: " Three places." }]);
});

test("a step changing state goes out sooner than text does", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  await pump(flow, target, { now: 1_000 });
  assert.equal(calls.length, 1);
  patchStep(flow, "c1", { status: "complete" });
  await pump(flow, target, { now: 1_300 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.chunks, [{ type: "task_update", id: "c1", title: "Search tools", status: "complete" }]);
});

test("a row that moved twice before a send goes out once, with its last state", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  patchStep(flow, "c1", { status: "complete", output: "3 results" });
  await pump(flow, target, { now: 1_000 });
  assert.deepEqual(calls[0].body.chunks, [{ type: "task_update", id: "c1", title: "Search tools", status: "complete", output: "3 results" }]);
});

test("a long turn opens a new message before Slack expires the stream, with the step list carried over", async () => {
  const { calls, target } = fake();
  const flow = thread();
  startPart(flow, "p1");
  say(flow, "Starting on it now.");
  await pump(flow, target, { now: 0 });
  assert.equal(calls[0].op, "chat.startStream");

  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  const later = 4 * 60_000 + 1;
  await pump(flow, target, { now: later });
  // The old message closes with what it hadn't shown yet...
  assert.equal(calls[1].op, "chat.stopStream");
  assert.equal(calls[1].body.ts, "1700.1");
  assert.deepEqual(calls[1].body.chunks, [{ type: "task_update", id: "c1", title: "Search tools", status: "in_progress" }]);

  // ...and the next thing to happen opens a fresh one that shows the steps so far.
  patchStep(flow, "c1", { status: "complete" });
  say(flow, " Found it.");
  await pump(flow, target, { now: later + 1_000 });
  assert.equal(calls[2].op, "chat.startStream");
  assert.deepEqual(calls[2].body.chunks, [
    { type: "task_update", id: "c1", title: "Search tools", status: "complete" },
    { type: "markdown_text", text: " Found it." },
  ]);
});

test("a pause closes the message, and the next stretch of work reopens with the steps", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "complete" });
  await pump(flow, target, { now: 0 });
  await pause(flow, target, 1_000);
  assert.equal(calls[1].op, "chat.stopStream");
  assert.equal(flow.ts, null);
  startPart(flow, "p2");
  say(flow, "You approved it, running now.");
  await pump(flow, target, { now: 2_000 });
  assert.equal(calls[2].op, "chat.startStream");
  assert.deepEqual(calls[2].body.chunks, [
    { type: "task_update", id: "c1", title: "Search tools", status: "complete" },
    { type: "markdown_text", text: "You approved it, running now." },
  ]);
});

test("Slack refusing a stream stops the attempts and hands the reply back to eve", async () => {
  const { calls, target } = fake();
  const refusing: Target = {
    ...target,
    api: async (op, body) => {
      calls.push({ op, body });
      return { ok: false, error: "message_not_in_streaming_state" };
    },
  };
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  await pump(flow, refusing, { now: 0 });
  assert.equal(flow.broken, true);
  assert.equal(await finish(flow, refusing, 1_000), false);
  assert.equal(calls.length, 1);
});

test("a stream that breaks after the message is up gets the whole reply in it, once", async () => {
  const { calls, target } = fake();
  let failAppends = false;
  const flaky: Target = {
    ...target,
    api: async (op, body) => {
      if (failAppends && op === "chat.appendStream") {
        calls.push({ op, body });
        return { ok: false, error: "message_not_in_streaming_state" };
      }
      return target.api(op, body);
    },
  };
  const flow = thread();
  startPart(flow, "p1");
  say(flow, "Starting on it now.");
  await pump(flow, flaky, { now: 1_000 });
  failAppends = true;
  say(flow, " Still going.");
  await pump(flow, flaky, { now: 3_000 });
  assert.equal(flow.broken, true);
  finishPart(flow, "Starting on it now. Still going. Done.");
  assert.equal(await finish(flow, flaky, 4_000), true);
  const last = calls.at(-1)!;
  assert.equal(last.op, "chat.update");
  assert.equal(last.body.markdown_text, "Starting on it now. Still going. Done.");
});

test("a DM keeps the post-then-edit path and carries no steps", async () => {
  const { calls, target } = fake();
  const flow = newFlow({ threadTs: "", native: false });
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  await pump(flow, target, { now: 0 });
  // Steps have nowhere to go without a thread, and a step alone doesn't open a DM message.
  assert.equal(calls.length, 0);

  startPart(flow, "p1");
  say(flow, "Sure, checking.");
  await pump(flow, target, { now: 1_000 });
  assert.equal(calls[0].op, "chat.postMessage");
  assert.equal(calls[0].body.markdown_text, "Sure, checking.");
  assert.equal(calls[0].body.thread_ts, undefined);

  say(flow, " Two places.");
  await pump(flow, target, { now: 3_000 });
  assert.equal(calls[1].op, "chat.update");
  assert.equal(calls[1].body.markdown_text, "Sure, checking. Two places.");
});

test("the reply closes the stream with the rest of its text", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  await pump(flow, target, { now: 0 });
  patchStep(flow, "c1", { status: "complete" });
  startPart(flow, "p2");
  say(flow, "Three routes: /, /login, /admin.");
  finishPart(flow, "Three routes: /, /login, /admin.");
  assert.equal(await finish(flow, target, 1_000), true);
  const last = calls.at(-1)!;
  assert.equal(last.op, "chat.stopStream");
  assert.equal(last.body.ts, "1700.1");
  assert.deepEqual(last.body.chunks, [
    { type: "task_update", id: "c1", title: "Search tools", status: "complete" },
    { type: "markdown_text", text: "Three routes: /, /login, /admin." },
  ]);
  assert.equal(flow.done, true);
});

test("nothing to show posts nothing, so eve's own reply stands", async () => {
  const { calls, target } = fake();
  const flow = thread();
  startPart(flow, "p1");
  say(flow, "ok");
  assert.equal(await finish(flow, target, 1_000), false);
  assert.equal(calls.length, 0);
});

test("a reply too long for one stream goes up whole through eve instead", async () => {
  const { calls, target } = fake();
  const flow = thread();
  finishPart(flow, "x".repeat(MAX_REPLY + 1));
  assert.equal(await finish(flow, target, 1_000), false);
  assert.equal(calls.length, 0);
});

test("a step list with no text still closes into one finished message", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "Search tools", status: "in_progress" });
  await pump(flow, target, { now: 0 });
  closeSteps(flow);
  assert.equal(await finish(flow, target, 1_000), true);
  assert.equal(calls.at(-1)!.op, "chat.stopStream");
});

test("a turn cancelled before any text leaves one closed message of steps", async () => {
  const { calls, target } = fake();
  const flow = thread();
  noteStep(flow, { id: "c1", title: "On satellite", status: "in_progress" });
  closeSteps(flow);
  // No pump ever ran: the turn had no text and died before its first send.
  assert.equal(await finish(flow, target, 1_000), true);
  assert.deepEqual(
    calls.map((call) => call.op),
    ["chat.startStream", "chat.stopStream"],
  );
  assert.deepEqual(calls[0].body.chunks, [{ type: "task_update", id: "c1", title: "On satellite", status: "error", output: "didn't finish" }]);
});

test("a settled flow never calls Slack again", async () => {
  const { calls, target } = fake();
  const flow: Flow = thread();
  flow.done = true;
  noteStep(flow, { id: "c1", title: "T", status: "in_progress" });
  await pump(flow, target, { now: 0, force: true });
  assert.equal(calls.length, 0);
  assert.equal(flow.steps.length, 0);
  assert.equal(flow.pending.length, 0);
});

test("thinking that arrives mid-answer leaves the answer's own part alone", () => {
  const flow = thread();
  startPart(flow, "reply-1");
  say(flow, "Checking the routes. ");
  think(flow, "reason-1", "The user wants the routes.");
  // The reasoning delta after this one, announce only on its first: it must land in the answer, which
  // is still the open text part.
  assert.equal(flow.partId, "reply-1");
  assert.equal(flow.thinkingPart, "reason-1");
  say(flow, "Three of them.");
  assert.equal(body(flow), "Checking the routes. Three of them.");
  assert.deepEqual(
    flow.steps.map((step) => step.id),
    ["t:reason-1"],
  );
});

test("a long stretch of thinking keeps only its tail, so channel state stays small", () => {
  const flow = thread();
  for (let n = 0; n < 40; n += 1) think(flow, "p1", `line ${n} of reasoning. `.repeat(10));
  assert.ok(flow.thinking.length <= 1_200, `kept ${flow.thinking.length} chars`);
  assert.match(flow.thinking, /of reasoning\.\s*$/);
  const details = flow.steps[0].details ?? "";
  assert.ok(details.length <= 160, `details were ${details.length} chars`);
});

test("a second thinking part starts a row of its own instead of overwriting the first", () => {
  const flow = thread();
  think(flow, "p1", "first thought");
  think(flow, "p2", "second thought");
  assert.deepEqual(
    flow.steps.map((step) => step.id),
    ["t:p1", "t:p2"],
  );
  assert.equal(flow.thinking, "second thought");
});

test("a refused stream names the scope Slack wanted, so the log says what to add", async () => {
  const warnings: string[] = [];
  const target: Target = {
    channel: "C1",
    api: async () => ({ ok: false, error: "missing_scope", needed: "chat:write", provided: "channels:read" }),
  };
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    const flow = thread();
    noteStep(flow, { id: "c1", title: "Web search", status: "in_progress" });
    await pump(flow, target, { now: 0, force: true });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing_scope \(needs chat:write, has channels:read\)/);
});
