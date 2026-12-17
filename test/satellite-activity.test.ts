import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { activityName, activityResult } from "../agent/lib/satellites/satellite-activity.ts";
import { handleSatelliteRefresh, render } from "../agent/lib/satellites/satellite-live.ts";

const helper = {
  call_id: "a",
  job_call_id: "a",
  satellite: "nest",
  title: "PRIVATE",
  job: "working" as const,
  job_started_at: new Date(0),
  job_ended_at: null,
  trace_from: "0",
  slack_channel: "C1",
  slack_ts: "1.2",
};
const running = {
  id: "1",
  kind: "activity" as const,
  text: activityName("bash", { command: "pnpm test --token PRIVATE" }),
  started_at: new Date(1000),
  finished_at: null,
  failed: null,
  output: null,
  exit_code: null,
};

function settled(raw: unknown) {
  const { failed, details, exit_code } = activityResult("completed", raw);
  return { failed, output: details, exit_code };
}

test("start, progress, completion and cancellation reflect only observed outcomes", () => {
  assert.match(render(helper, [], 0).text, /Waiting for the first tool call/);
  const progress = render(helper, [running], 61_000);
  assert.match(progress.text, /nest · Working · 1m 1s/);
  assert.match(progress.text, /pnpm test.*Running.*1m 0s/);
  assert.equal(progress.blocks[0].type, "plan");
  assert.match(JSON.stringify(progress.blocks), /sat_refresh/);
  const finished = { ...helper, job: "completed" as const, job_ended_at: new Date(62_000) };
  const success = { ...running, finished_at: new Date(61_000), ...settled({ exitCode: 0, stdout: "# pass 32\n# fail 0\nPRIVATE" }) };
  const result = render(finished, [success], 100_000);
  assert.match(result.text, /Helper finished · 1m 2s/);
  assert.match(result.text, /Done in 1m 0s · exit 0 · 32 passed · 0 failed/);
  assert.match(JSON.stringify(result.blocks), /Done in 1m 0s · exit 0 · 32 passed · 0 failed/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|sat_refresh|Running/);
  for (const job of ["cancelled", "failed", "completed"] as const) {
    const view = render({ ...finished, job }, [running], 100_000);
    assert.match(view.text, /No result recorded.*1m 1s/);
    assert.match(view.text, /Helper (stopped|failed|finished with issues)/);
    assert.doesNotMatch(JSON.stringify(view), /✓|sat_refresh|Running/);
  }
});

test("long jobs retain failed evidence, not legacy logs, notes, thoughts or command arguments", () => {
  const failed = { ...running, finished_at: new Date(1000), ...settled({ exitCode: 2, stderr: "PRIVATE" }) };
  const entries = Array.from({ length: 100 }, () => ({ ...running, finished_at: new Date(3000), failed: false }));
  const old = ["thought", "tool", "note"].map((kind) => ({ ...running, kind, text: "PRIVATE", output: "PRIVATE" }));
  const view = render({ ...helper, job: "completed" }, [failed, ...entries, ...old] as any);
  assert.match(view.text, /finished with issues/);
  assert.match(view.text, /exit 2 · 1 stderr line/);
  assert.match(view.text, /101 tool calls · 1 failed/);
  assert.equal((view.blocks[0] as any).tasks.length, 1);
  assert.match(JSON.stringify(view.blocks), /Failed in 0ms · exit 2 · 1 stderr line/);
  assert.ok(view.text.length < 1000);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
});

test("tool-level errors cannot become a success or expose the error body", () => {
  assert.equal(activityName("run_job", { command: "make build PRIVATE" }), "Background job: make build");
  assert.equal(activityName("bash", { command: "PRIVATE" }), "Shell command");
  for (const data of [{ error: "PRIVATE" }, { timedOut: true }, { exitCode: null }, { ok: false }]) {
    const result = activityResult("completed", data);
    assert.equal(result.failed, true);
    assert.doesNotMatch(result.output, /PRIVATE|Done/);
  }
});

test("only the owner can refresh the clicked message; a racing close wins", async (t) => {
  process.env.B_OWNER_SLACK_ID = "owner";
  let job = "working";
  const db = t.mock.method(pg.Pool.prototype, "query", async (sql: string, args: string[]) => {
    if (sql.startsWith("create table")) return {};
    if (sql.includes("slack_channel = $1")) return { rows: args[0] === "C1" && args[1] === "1.2" ? [helper] : [] };
    if (sql.includes("from satellite_helper")) return { rows: [{ ...helper, job }] };
    assert.deepEqual(args, ["a", "0"]);
    return { rows: [running] };
  });
  const edits: string[] = [];
  const slack = {
    channelId: "C1",
    async request(op: string, body: any) {
      assert.equal(op, "chat.update");
      assert.equal(body.ts, "1.2");
      edits.push(body.text);
      job = "cancelled";
    },
  };
  await handleSatelliteRefresh({ user: { id: "guest" }, messageTs: "1.2" }, slack);
  assert.equal(db.mock.callCount(), 0);
  await handleSatelliteRefresh({ user: { id: "owner" }, messageTs: "old" }, slack);
  assert.equal(edits.length, 0);
  await handleSatelliteRefresh({ user: { id: "owner" }, messageTs: "1.2" }, slack);
  assert.equal(edits.length, 2);
  assert.match(edits[0], /Working/);
  assert.match(edits[1], /Helper stopped/);
});
