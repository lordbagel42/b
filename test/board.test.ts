// Tests the mapping from a Vercel Board thread to the Task shape the TUI and the board tool read.
// Everything b shows about a task comes from there: its state from the board's own task state (plus
// b's `status` label for work in progress), its title and detail from the root's text, and its
// priority from a label. No board calls: the thread views are built by hand.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BoardAccessError, boardReason, toTask } from "../agent/lib/mission-control/board.ts";

type View = Parameters<typeof toTask>[0];

const view = (over: {
  text?: string;
  labels?: Record<string, string>;
  state?: string;
  at?: string;
  editedAt?: string;
  last?: string | null;
} = {}): View =>
  ({
    message: {
      id: "msg_1_1",
      channel: "work",
      text: over.text ?? "something to do",
      createdAt: over.at ?? "2026-12-11T01:00:00.000Z",
      ...(over.editedAt ? { editedAt: over.editedAt } : {}),
      ...(over.labels ? { labels: over.labels } : {}),
      ...(over.state ? { task: { state: over.state } } : {}),
      author: { handle: "b", name: "b" },
    },
    replies: over.last ? 1 : 0,
    last: over.last ? { id: "msg_1_2", createdAt: over.last } : null,
  }) as View;

test("a ready task is next, at the default priority, with its detail below the title", () => {
  const task = toTask(view({ text: "write the test\n\nand make it fail first", state: "ready", labels: { priority: "2" } }));
  assert.equal(task.status, "next");
  assert.equal(task.priority, 2);
  assert.equal(task.title, "write the test");
  assert.equal(task.detail, "and make it fail first");
  assert.equal(task.doneAt, null);
  assert.equal(task.source, "b");
});

test("a title written as a markdown heading loses its hashes", () => {
  assert.equal(toTask(view({ text: "### fix the thing" })).title, "fix the thing");
});

test("no priority label reads as 3, a nonsense label as 3, and out of range is clamped", () => {
  assert.equal(toTask(view()).priority, 3);
  assert.equal(toTask(view({ labels: { priority: "soon" } })).priority, 3);
  assert.equal(toTask(view({ labels: { priority: "9" } })).priority, 5);
  // 0 is the tool's "not given", so it keeps the default rather than clamping up to 1.
  assert.equal(toTask(view({ labels: { priority: "0" } })).priority, 3);
});

test("a claimed task is doing, and so is a ready one b marked doing itself", () => {
  assert.equal(toTask(view({ state: "claimed" })).status, "doing");
  assert.equal(toTask(view({ state: "ready", labels: { status: "doing" } })).status, "doing");
});

test("a blocked task is blocked and a finished one is done", () => {
  assert.equal(toTask(view({ state: "blocked" })).status, "blocked");
  for (const state of ["completed", "failed", "canceled"]) assert.equal(toTask(view({ state })).status, "done");
});

test("a done task's doneAt is its latest activity, not its creation", () => {
  const task = toTask(
    view({ state: "completed", at: "2026-12-11T01:00:00.000Z", editedAt: "2026-12-11T02:00:00.000Z", last: "2026-12-11T03:00:00.000Z" }),
  );
  assert.equal(task.doneAt, "2026-12-11T03:00:00.000Z");
  assert.equal(task.updatedAt, "2026-12-11T03:00:00.000Z");
});

test("a board refusal is shown as it is, and anything else is left to the caller", () => {
  assert.equal(boardReason(new BoardAccessError("Grant the project access: vercel board grants create")), "Grant the project access: vercel board grants create");
  assert.equal(boardReason(new Error("boom")), null);
  assert.equal(boardReason("boom"), null);
});
