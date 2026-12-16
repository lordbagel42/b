import assert from "node:assert/strict";
import { test } from "node:test";
import { cardDue, CARD_HEARTBEAT_MS, progressView, renderGroup, renderWorker, stopRequested } from "../agent/lib/workers/worker-card.ts";
import { slackCardTarget } from "../agent/lib/slack/slack-bot.ts";
import { parseSlackThreadId } from "../agent/lib/slack/slack-thread.ts";
import { workerTitle } from "../agent/lib/cards/step-labels.ts";
import { workerRow } from "../agent/lib/workers/workers.ts";

const row = (fields: Record<string, unknown>) =>
  workerRow({
    task: "private brief",
    turn_key: "v2",
    card_thread: "slack:D1:",
    turn_started: new Date(0),
    updated_at: new Date(63700),
    reply: null,
    ...fields,
  });

const worker = row({ id: "w-1", title: "Repair deployment", status: "working", reply: "final result" });
const steps = [
  { label: "Checking lockfile", result: "update", at: new Date(3000) },
  { label: "Build", result: null, at: new Date(1000) },
];

test("worker card binds the one control it has to the displayed turn and hides unfinished replies", () => {
  const card = renderWorker(worker, steps, false, 512000);
  assert.match(card.text, /Running · 8m 32s/);
  assert.match(JSON.stringify(card.blocks), /Checking lockfile/);
  assert.doesNotMatch(JSON.stringify(card), /private brief|final result/);
  const actions = card.blocks.at(-1) as { elements: { action_id: string; value: string }[] };
  assert.equal(actions.type, "actions");
  assert.deepEqual(
    actions.elements.map((b) => [b.action_id, JSON.parse(b.value)]),
    [["b_worker_progress", ["w-1", "v2"]]],
  );
});

test("one tool stays visible while parallel calls finish; progress retains history", () => {
  const parallel = [
    { label: "Read log", result: "Done", at: new Date(4000) },
    ...steps,
    { label: "Install", result: null, at: new Date(0) },
  ];
  const card = JSON.stringify(renderWorker(worker, parallel));
  assert.match(card, /Build · In progress/);
  assert.doesNotMatch(card, /Read log|Install/);
  const history = JSON.stringify(renderWorker(worker, parallel, true));
  assert.match(history, /Install.*Build.*Read log/);
  assert.match(JSON.stringify(renderWorker({ ...worker, status: "done" }, parallel)), /Read log · Done/);
});

test("completed card freezes elapsed time, drops every destructive control and shows missing evidence honestly", () => {
  const card = renderWorker({ ...worker, status: "done" }, steps, false, 512000);
  assert.match(card.text, /Finished · 1m 3s/);
  assert.match(JSON.stringify(card), /final result/);
  assert.match(JSON.stringify(card), /No result recorded/);
  assert.doesNotMatch(JSON.stringify(card), /b_worker_stop|b_worker_input|In progress/);
});

test("shared channels get status only; the private progress modal has milestones", () => {
  const shared = { ...worker, cardThread: "slack:C1:10.55" };
  assert.doesNotMatch(JSON.stringify(renderWorker(shared, steps)), /Repair deployment|Checking lockfile|Build|private brief|final result/);
  const modal = JSON.stringify(renderWorker(shared, steps, true));
  assert.match(modal, /Checking lockfile/);
  assert.doesNotMatch(modal, /private brief/);
});

const explained = [
  {
    label: "Vercel get runtime logs",
    result: "Done",
    at: new Date(2000),
    thinking: "The deploy is green but the route 500s, so read the logs for this deployment.",
  },
  { label: "Read file", result: "Done", at: new Date(1000), thinking: null },
];

test("a step says why it ran, in the current step and in the progress modal alike", () => {
  const why = /The deploy is green but the route 500s/;
  const current = renderWorker(worker, explained);
  const modal = renderWorker(worker, explained, true);
  assert.match(JSON.stringify(current), why);
  assert.match(JSON.stringify(modal), why);
  // The modal keeps the whole timeline, the card only the step in flight, and both show its reason.
  assert.match(JSON.stringify(modal), /Read file · Done/);
  assert.doesNotMatch(JSON.stringify(current), /Read file/);
  // A step with no reasoning adds nothing: no empty line under it.
  const blocks = modal.blocks as { elements?: { text: string }[] }[];
  assert.equal(blocks.filter((b) => b.elements?.[0]?.text === "").length, 0);
});

test("reasoning is clipped to one short line under its step", () => {
  const long = "Checked the lockfile ".repeat(60);
  const card = JSON.stringify(renderWorker(worker, [{ label: "Build", result: null, at: new Date(1000), thinking: long }], true));
  const thinking = (
    renderWorker(worker, [{ label: "Build", result: null, at: new Date(1000), thinking: long }], true).blocks as {
      elements?: { text: string }[];
    }[]
  ).find((b) => b.elements?.[0]?.text?.startsWith("Checked the lockfile"));
  assert.ok(thinking, "the reasoning should be on the card");
  const text = thinking!.elements![0].text;
  assert.equal(text.length, 350);
  assert.match(text, /…$/);
  assert.match(card, /Build · In progress/);
});

// Two jobs started from one Slack message, with ids that don't sort like the start order.
const older = row({ id: "w-z9", title: "Repair deployment", status: "working", turn_started: new Date(0) });
const newer = row({ id: "w-a1", title: "Read the worker logs", status: "working", turn_started: new Date(30000) });
const group = [
  { worker: older, steps },
  { worker: newer, steps: [] },
];
const rows = (card: { blocks: object[] }) =>
  card.blocks.filter((b) => b.type === "section" && (b as { accessory?: object }).accessory) as {
    text: { text: string };
    accessory: { action_id: string; value: string };
  }[];

test("private cards show the running Bash command and retain it in progress history", () => {
  const bash = (command: string) => workerTitle({ name: "bash", label: `Run ${command}`, input: { command } });
  const label = bash("rg -n tokenCount agent");
  const job = { worker: older, steps: [{ label, result: null, at: new Date(1000) }] };
  assert.match(JSON.stringify(renderGroup([job])), /\$ rg -n tokenCount agent · In progress/);
  assert.match(JSON.stringify(renderGroup([job, { worker: newer, steps: [] }])), /\$ rg -n tokenCount agent/);
  assert.match(JSON.stringify(progressView(older, [{ ...job.steps[0], result: "Exit 0" }])), /\$ rg -n tokenCount agent · Exit 0/);
  assert.equal(bash("curl --token private"), "Bash");
  assert.equal(bash("API_KEY=private pnpm test"), "Bash");
  assert.equal(bash("python3 <<'PY'\nprint('private')\nPY"), "$ python3 <<'PY' …");
});

test("two jobs in one group render one message with one row each, in start order", () => {
  const card = renderGroup(group, 512000);
  // One message, not two: one bold title, one context line, one row per job. No header block.
  assert.equal(card.blocks.filter((b) => b.type === "header").length, 0);
  assert.deepEqual((card.blocks[0] as { text: { text: string } }).text.text, "*Background jobs*");
  assert.deepEqual((card.blocks[1] as { elements: { text: string }[] }).elements[0].text, "2 running · 8m 32s");
  assert.equal(card.text, "Background jobs · 2 running");
  const jobRows = rows(card);
  assert.deepEqual(
    jobRows.map((r) => r.text.text),
    ["*Repair deployment*\nRunning · 8m 32s", "*Read the worker logs*\nRunning · 8m 2s"],
  );
  // Exactly one accessory per row, and nothing else clickable on the card.
  assert.deepEqual(
    jobRows.map((r) => [r.accessory.action_id, JSON.parse(r.accessory.value)]),
    [
      ["b_worker_progress", ["w-z9", "v2"]],
      ["b_worker_progress", ["w-a1", "v2"]],
    ],
  );
  assert.doesNotMatch(JSON.stringify(card), /b_worker_stop|b_worker_input|"actions"/);
});

test("a shared channel group leaks no title, task, step or reply, and still tells the jobs apart", () => {
  const shared = [
    { worker: { ...older, cardThread: "slack:C1:10.55", reply: "final result" }, steps },
    { worker: { ...newer, cardThread: "slack:C1:10.55" }, steps: [] },
  ];
  const card = renderGroup(shared, 512000);
  assert.doesNotMatch(JSON.stringify(card), /Repair deployment|Read the worker logs|Checking lockfile|Build|private brief|final result/);
  assert.deepEqual(
    rows(card).map((r) => r.text.text),
    ["*Job 1*\nRunning · 8m 32s", "*Job 2*\nRunning · 8m 2s"],
  );
});

test("a finished group is one message with every job's final state, and the replies where the thread is private", () => {
  const finished = [
    { worker: { ...older, status: "done", reply: "Deploy is green again." }, steps },
    { worker: { ...newer, status: "failed", updatedAt: new Date(94000) }, steps: [] },
  ];
  const card = renderGroup(finished, 512000);
  assert.equal(card.text, "Background jobs · 1/2 finished");
  assert.equal((card.blocks[1] as { elements: { text: string }[] }).elements[0].text, "1/2 finished · 1m 4s");
  assert.deepEqual(
    rows(card).map((r) => r.text.text),
    ["*Repair deployment*\nFinished · 1m 3s", "*Read the worker logs*\nFailed · 1m 4s"],
  );
  assert.match(JSON.stringify(card), /Deploy is green again\./);
  // The same finished group in a shared channel keeps the states and drops the answer.
  const shared = renderGroup(
    finished.map((j) => ({ ...j, worker: { ...j.worker, cardThread: "slack:C1:10.55" } })),
    512000,
  );
  assert.doesNotMatch(JSON.stringify(shared), /Deploy is green again|Repair deployment|Read the worker logs/);
  assert.deepEqual(
    rows(shared).map((r) => r.text.text),
    ["*Job 1*\nFinished · 1m 3s", "*Job 2*\nFailed · 1m 4s"],
  );
});

test("a worker with no group still gets the card it got before, on its own message", () => {
  const card = renderGroup([{ worker, steps }], 512000);
  assert.equal((card.blocks[0] as { text: { text: string } }).text.text, "*Repair deployment*");
  assert.equal((card.blocks[1] as { elements: { text: string }[] }).elements[0].text, "Running · 8m 32s · w-1");
  assert.equal(card.text, "Repair deployment · Running · 8m 32s · w-1");
  assert.equal(rows(card).length, 0);
  assert.deepEqual(
    (card.blocks.at(-1) as { elements: { action_id: string }[] }).elements.map((b) => b.action_id),
    ["b_worker_progress"],
  );
});

test("the progress modal carries both controls for a live job, and none once it has ended", () => {
  const live = progressView(worker, steps);
  assert.equal(live.callback_id, "b_worker_input");
  assert.deepEqual(JSON.parse(live.private_metadata), ["w-1", "v2"]);
  assert.deepEqual(live.submit, { type: "plain_text", text: "Send" });
  assert.match(JSON.stringify(live.blocks), /Stop this job\. Work already completed won’t be undone\./);
  assert.match(JSON.stringify(live.blocks), /"block_id":"guidance"/);
  // Still the whole timeline, still nothing private in it.
  assert.match(JSON.stringify(live.blocks), /Checking lockfile/);
  const ended = progressView({ ...worker, status: "done" }, steps);
  assert.equal(ended.submit, undefined);
  assert.doesNotMatch(JSON.stringify(ended.blocks), /"block_id":"stop"|"block_id":"guidance"/);
});

test("stop is only read from the ticked box, never from an empty submit", () => {
  const submit = (values: Record<string, string>, selected: string[] = []) => ({
    values,
    raw: { view: { state: { values: { stop: { stop: { selected_options: selected.map((value) => ({ value })) } } } } } },
  });
  assert.equal(stopRequested(submit({ instruction: "check the logs" })), false);
  assert.equal(stopRequested(submit({ stop: "", instruction: "check the logs" }, ["stop"])), true);
  assert.equal(stopRequested(submit({ stop: "stop" })), true);
});

// A card was only rewritten when a step landed, so one long call left a running job's card frozen at
// the time of its last step: the swarm card read "Running · 40s" for fifty minutes and looked dead
// (2026-12-13). A live card now gets a heartbeat rewrite.
test("a running job's card is rewritten for the clock alone when one long call leaves no new step", () => {
  const synced = new Date("2026-12-13T02:31:24.000Z");
  const now = synced.getTime() + CARD_HEARTBEAT_MS;
  assert.equal(cardDue({ updatedAt: synced, syncedAt: synced, live: true }, now), true);
  assert.equal(cardDue({ updatedAt: synced, syncedAt: synced, live: true }, synced.getTime() + 30_000), false);
  // A finished job is not redrawn for the clock: its time no longer moves.
  assert.equal(cardDue({ updatedAt: synced, syncedAt: synced, live: false }, now), false);
  // Neither is one that already moved: the step itself makes it due straight away.
  assert.equal(cardDue({ updatedAt: new Date(synced.getTime() + 1), syncedAt: synced, live: false }, synced.getTime() + 1), true);
  // And a job with no card at all is always due, so one is posted instead of skipped.
  assert.equal(cardDue({ updatedAt: synced, syncedAt: null, live: true }, synced.getTime()), true);
});

// "why's there no worker card in this thread?" (2026-12-13): the card target is what decides there is
// a card at all, and which message it is.
test("a job started in a channel thread gets one card in that thread, keyed to the message it answered", async () => {
  const target = await slackCardTarget({
    channelId: "C08T6CY7S10",
    threadTs: "1797126135.813589",
    triggeringMessageTs: "1797128992.882919",
  });
  assert.deepEqual(target, {
    thread: "slack:C08T6CY7S10:1797126135.813589",
    group: "slack:C08T6CY7S10:1797126135.813589|1797128992.882919",
  });
  // The thread it names is the thread the card is posted into, not the channel's top level.
  assert.deepEqual(parseSlackThreadId(target!.thread), { channelId: "C08T6CY7S10", threadTs: "1797126135.813589" });
  // Two jobs started from that one message are one message: one group, so the second edits the first
  // card instead of posting a second one beside it.
  const again = await slackCardTarget({
    channelId: "C08T6CY7S10",
    threadTs: "1797126135.813589",
    triggeringMessageTs: "1797128992.882919",
  });
  assert.equal(again!.group, target!.group);
  const one = renderGroup(
    [{ worker: row({ id: "w-a", status: "working", card_thread: target!.thread, card_group: target!.group }), steps }],
    60000,
  );
  assert.equal(one.blocks.filter((b) => (b as { type: string }).type === "header").length, 0);
  assert.match(one.text, /^Background job · Running/);
});

// A card that predates its group (started before groups existed, or before its group's row was ever
// written) must be picked up and edited, not skipped: no job may end up with a card nobody refreshes.
test("a card that predates its group is due, and a group with one job still renders in place", async () => {
  const old = new Date("2026-12-13T01:44:15.000Z");
  const worker = row({
    id: "w-b81cab30",
    title: "APK to 500 shards",
    status: "working",
    card_ts: "1797126255.876969",
    card_group: null,
    turn_started: old,
    updated_at: old,
    card_synced: old,
  });
  // Legacy card, no group row anywhere: the sweep's own rule still says this message is due.
  assert.equal(cardDue({ updatedAt: worker.updatedAt, syncedAt: old, live: true }, old.getTime() + CARD_HEARTBEAT_MS), true);
  // Its message is the one it already has, so the rewrite is an edit of the card people are looking
  // at rather than a second card.
  assert.equal(worker.cardTs, "1797126255.876969");
  const card = renderGroup([{ worker, steps }], old.getTime() + 60_000);
  assert.match(card.text, /Running · 1m 0s · w-b81cab30/);
});
