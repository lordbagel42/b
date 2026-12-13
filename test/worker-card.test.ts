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
