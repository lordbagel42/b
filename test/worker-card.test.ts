import assert from "node:assert/strict";
import { test } from "node:test";
import { renderWorker } from "../agent/lib/worker-card.ts";
import { workerRow } from "../agent/lib/workers.ts";

const worker = workerRow({
  id: "w-1",
  title: "Repair deployment",
  task: "private brief",
  status: "working",
  turn_key: "v2",
  card_thread: "slack:D1:",
  turn_started: new Date(0),
  updated_at: new Date(63700),
  reply: "final result",
});
const steps = [
  { label: "Checking lockfile", result: "update", at: new Date(3000) },
  { label: "Build", result: null, at: new Date(1000) },
];

test("worker card binds controls to the displayed turn and hides unfinished replies", () => {
  const card = renderWorker(worker, steps, false, 512000);
  assert.match(card.text, /Running · 8m 32s/);
  assert.match(JSON.stringify(card.blocks), /Checking lockfile/);
  assert.doesNotMatch(JSON.stringify(card), /private brief|final result/);
  const actions = card.blocks.at(-1) as { elements: { value: string; confirm?: object }[] };
  assert.deepEqual(
    actions.elements.map((b) => JSON.parse(b.value)),
    Array(3).fill(["w-1", "v2"]),
  );
  assert.ok(actions.elements[2].confirm);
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

test("completed card freezes elapsed time, drops destructive controls and shows missing evidence honestly", () => {
  const card = renderWorker({ ...worker, status: "done" }, steps, false, 512000);
  assert.match(card.text, /Finished · 1m 3s/);
  assert.match(JSON.stringify(card), /final result/);
  assert.match(JSON.stringify(card), /No result recorded/);
  assert.doesNotMatch(JSON.stringify(card), /b_worker_stop|b_worker_input|In progress/);
});

test("shared channels get status only; private progress modal has milestones and no buttons", () => {
  const shared = { ...worker, cardThread: "slack:C1:10.55" };
  assert.doesNotMatch(JSON.stringify(renderWorker(shared, steps)), /Repair deployment|Checking lockfile|Build|private brief|final result/);
  const modal = JSON.stringify(renderWorker(shared, steps, true));
  assert.match(modal, /Checking lockfile/);
  assert.doesNotMatch(modal, /b_worker_stop|b_worker_input|private brief/);
});

const explained = [
  { label: "Vercel get runtime logs", result: "Done", at: new Date(2000), thinking: "The deploy is green but the route 500s, so read the logs for this deployment." },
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
  const thinking = (renderWorker(worker, [{ label: "Build", result: null, at: new Date(1000), thinking: long }], true).blocks as {
    elements?: { text: string }[];
  }[]).find((b) => b.elements?.[0]?.text?.startsWith("Checked the lockfile"));
  assert.ok(thinking, "the reasoning should be on the card");
  const text = thinking!.elements![0].text;
  assert.equal(text.length, 350);
  assert.match(text, /…$/);
  assert.match(card, /Build · In progress/);
});
