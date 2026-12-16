// The Satellite live log's card rendering: every command a helper runs, with its exit code, how
// long it took, and the tail of its output. render is pure, and importing the module touches no
// database, so these fixtures are plain objects.
import assert from "node:assert/strict";
import { test } from "node:test";

import { render } from "../agent/lib/satellites/satellite-live.ts";

const T0 = Date.UTC(2026, 11, 12, 0, 0, 0);
const at = (ms: number) => new Date(T0 + ms);

function helper(overrides: Record<string, unknown> = {}) {
  return {
    call_id: "call-1",
    job_call_id: "call-1",
    satellite: "sat-1",
    title: "check the disk",
    job: "completed",
    job_started_at: at(0),
    job_ended_at: at(60_000),
    trace_from: "0",
    slack_channel: "C1",
    slack_ts: "1700000000.000001",
    ...overrides,
  } as any;
}

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: "1",
    kind: "tool",
    text: "Run df -h",
    started_at: at(0),
    finished_at: at(420),
    failed: false,
    output: "overlay 20G 40%",
    exit_code: 0,
    ...overrides,
  } as any;
}

const tasks = (view: ReturnType<typeof render>) => (view.blocks[0] as any).tasks as Record<string, any>[];
const outputText = (task: Record<string, any>) => task.output?.elements?.[0]?.elements?.[0]?.text as string | undefined;

test("a finished command row shows its duration, exit code, and output tail", () => {
  const [row] = tasks(render(helper(), [entry()]));
  assert.equal(row.task_id, "s1");
  assert.equal(row.title, "Run df -h");
  assert.equal(row.status, "complete");
  assert.equal(outputText(row), "Done in 420ms · exit 0 · overlay 20G 40%");
});

test("a failed command row shows the failed duration and nonzero exit code", () => {
  const [row] = tasks(
    render(helper(), [entry({ finished_at: at(3000), failed: true, exit_code: 1, output: "df: /nope: no such file or directory" })]),
  );
  assert.equal(row.status, "error");
  assert.equal(outputText(row), "Failed in 3s · exit 1 · df: /nope: no such file or directory");
});

test("a finished row always shows a duration, and an exit code only when one was recorded", () => {
  const [noOutput] = tasks(render(helper(), [entry({ output: null })]));
  assert.equal(outputText(noOutput), "Done in 420ms · exit 0");

  const [noExit] = tasks(render(helper(), [entry({ finished_at: at(90_000), exit_code: null })]));
  assert.equal(outputText(noExit), "Done in 1m 30s · overlay 20G 40%");
});

test("row output clips to 420 characters on one line", () => {
  const [row] = tasks(render(helper(), [entry({ output: "x".repeat(600) })]));
  const text = outputText(row);
  assert.ok(text);
  assert.equal(text.length, 420);
  assert.ok(text.endsWith("…"));
  assert.ok(!text.includes("\n"));
});

test("a running command row is in progress with no output", () => {
  const [row] = tasks(
    render(helper({ job: "working", job_ended_at: null }), [entry({ finished_at: null, failed: null, output: "stale" })], T0 + 5000),
  );
  assert.equal(row.status, "in_progress");
  assert.equal(row.output, undefined);
});

test("thought rows are not rendered as steps", () => {
  const rows = tasks(
    render(helper(), [entry({ id: "1", kind: "thought", text: "the disk is probably fine", finished_at: at(100) }), entry({ id: "2" })]),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_id, "s2");
});

test("the card shows only the latest command, preferring a still-running parallel call", () => {
  const entries = Array.from({ length: 35 }, (_, i) =>
    entry({ id: String(i + 1), text: `Run cmd-${i + 1}`, finished_at: at(2000 + i * 1000) }),
  );
  assert.deepEqual(
    tasks(render(helper(), entries)).map((r) => r.task_id),
    ["s35"],
  );
  entries[12].finished_at = entries[21].finished_at = null;
  const live = render(helper({ job: "working", job_ended_at: null }), entries, T0 + 60000);
  assert.deepEqual(
    tasks(live).map((r) => r.task_id),
    ["s22"],
  );
  assert.doesNotMatch(live.text, /cmd-13|cmd-35/);
  assert.match(live.text, /35 tool calls · 2 running/);
});
