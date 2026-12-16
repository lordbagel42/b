// A stopped stream's rows. Slack sets any task still pending or in_progress to `error` when a stream
// stops (chat.startStream's stream timeout, the same finalize path), and one `error` row reddens the
// whole plan, which is the warning triangle on a message that actually posted fine. So a final render
// settles every row that is not a real failure, and a live render keeps showing the work in flight.
import assert from "node:assert/strict";
import { test } from "node:test";

import { planChunks, planMessage, type Step, type StepChunk } from "../agent/lib/cards/steps-card.ts";

/** A turn caught in the middle: one call done, one running, one queued, the reply streaming. */
const midTurn: Step[] = [
  { id: "model", title: "Model: test/model-1", status: "complete" },
  { id: "call-done", title: "Reading the thread", status: "complete" },
  { id: "call-running", title: "Running a command on a Satellite: df -h", status: "in_progress" },
  { id: "call-queued", title: "Posting the file", status: "pending" },
  { id: "reply", title: "Responding", status: "in_progress" },
];

const final = { ms: 7000, running: false, failed: false };
const live = { ms: 7000, running: true, failed: false };

/** The rows of a chunk list, which are the task_update chunks; the first chunk is the plan title. */
const rows = (chunks: StepChunk[]) =>
  chunks.flatMap((chunk) => (chunk.type === "task_update" ? [[chunk.id, chunk.status] as const] : []));

/** The task rows of a plan block, as the block path posts them. */
const blockRows = (steps: readonly Step[], timing: { ms: number; running: boolean; failed: boolean }) => {
  const plan = planMessage(steps, timing).blocks[0] as unknown as { tasks: { task_id: string; status: string }[] };
  return plan.tasks.map((task) => [task.task_id, task.status] as const);
};

test("a stopped stream leaves no task pending or in progress", () => {
  // This is the bug: content.completed stops the stream before the turn settles, so the reply row is
  // still in progress and Slack turns it into `error`, which reddens the whole plan.
  assert.deepEqual(rows(planChunks(midTurn, final)), [
    ["model", "complete"],
    ["call-done", "complete"],
    ["call-running", "complete"],
    ["call-queued", "complete"],
    ["reply", "complete"],
  ]);
});

test("the plan block on a finished message settles its rows the same way", () => {
  assert.deepEqual(blockRows(midTurn, final), [
    ["model", "complete"],
    ["call-done", "complete"],
    ["call-running", "complete"],
    ["call-queued", "complete"],
    ["reply", "complete"],
  ]);
});

test("a live list still shows what is running and what is queued", () => {
  assert.deepEqual(rows(planChunks(midTurn, live)), [
    ["model", "complete"],
    ["call-done", "complete"],
    ["call-running", "in_progress"],
    // A chunk has no `pending` status, so a queued row reads as in progress while it waits.
    ["call-queued", "in_progress"],
    ["reply", "in_progress"],
  ]);
});

test("a real failure stays a failure in the final render", () => {
  const failed: Step[] = [
    { id: "model", title: "Model: test/model-1", status: "complete" },
    { id: "call-broke", title: "Running a command on a Satellite: df -h", status: "error" },
    { id: "reply", title: "Responding", status: "error" },
  ];
  const timing = { ms: 900, running: false, failed: true };
  assert.deepEqual(rows(planChunks(failed, timing)), [
    ["model", "complete"],
    ["call-broke", "error"],
    ["reply", "error"],
  ]);
  assert.deepEqual(blockRows(failed, timing), [
    ["model", "complete"],
    ["call-broke", "error"],
    ["reply", "error"],
  ]);
});
