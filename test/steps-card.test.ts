// The pure half of the steps card: titles, result lines, step assembly, and the plan message.
// The Slack lifecycle in the same module (posting, throttling) is not unit tested here.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionView } from "eve/events";

import {
  buildSteps,
  inputPreview,
  planChunks,
  planMessage,
  planTitle,
  resultLine,
  stepsEnabled,
  tokenText,
  turnRuns,
  turnTokens,
  type Step,
  type StepCall,
} from "../agent/lib/steps-card.ts";
import { titleFor } from "../agent/lib/step-labels.ts";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 12, 0, 0, 0) + seconds * 1000).toISOString();

const call = (overrides: Partial<StepCall> & { callId: string }): StepCall => ({
  name: "slack_read",
  kind: "tool",
  state: "completed",
  ...overrides,
});

test("titles map known tools to present-continuous phrases", () => {
  const phrases: Record<string, string> = {
    slack_read: "Reading conversation history",
    slack_channel_history: "Reading conversation history",
    slack_thread_replies: "Reading a thread",
    slack_channels: "Looking up channels",
    slack_profile: "Looking up someone's profile",
    slack_user_names: "Looking up names",
    slack_link: "Building a link",
    show_card: "Posting a card",
    send_message: "Sending a message",
    post_file: "Posting a file",
    workers: "Starting a background job",
    code: "Writing code",
    think: "Thinking it through",
    web: "Searching the web",
    web_search: "Searching the web",
    web_fetch: "Reading a page",
    atlas: "Checking what you have",
    ability: "Checking saved abilities",
    memory__search_notes: "Searching b's notes",
    memory__search_conversations: "Searching b's notes",
    memory__read: "Updating b's notes",
    memory__write: "Updating b's notes",
    memory__edit: "Updating b's notes",
    on_satellite: "Starting a job on a Satellite",
    satellite_exec: "Running a command on a Satellite",
    satellite_job: "Running a command on a Satellite",
    satellite_fetch: "Reaching a device from a Satellite",
    satellite_activity: "Reading a Satellite's command log",
    routine_history: "Checking routines",
    schedule__routines: "Checking routines",
    start_call: "Making a phone call",
    get_call: "Making a phone call",
    hang_up_call: "Making a phone call",
    semoji: "Picking an emoji",
    publish_page: "Publishing a page",
    report_issue: "Filing a report",
    my_reports: "Checking b's reports",
    board: "Updating the task board",
    dream: "Reading back old conversations",
  };
  for (const [name, phrase] of Object.entries(phrases)) {
    assert.equal(titleFor({ name }), phrase, name);
  }
});

test("titles keep eve's label for unmapped tools and strip one leading verb for mapped ones", () => {
  assert.equal(titleFor({ name: "read_file", label: "Read agent/lib/db.ts" }), "Read agent/lib/db.ts");
  assert.equal(titleFor({ name: "satellite_exec", label: "Run df -h" }), "Running a command on a Satellite: df -h");
  assert.equal(titleFor({ name: "slack_read", label: "" }), "Reading conversation history");
  assert.equal(titleFor({ name: "slack_read", label: "Reading conversation history" }), "Reading conversation history");
  assert.equal(titleFor({ name: "web_search", label: "search the cat cafe menu" }), "Searching the web: the cat cafe menu");
  assert.equal(titleFor({ name: "satellite_fetch", label: "Fetch rest.device/list" }), "Reaching a device from a Satellite: rest.device/list");
  assert.equal(titleFor({ name: "read_file" }), "read file");
  assert.equal(titleFor({ name: "some_helper", kind: "agent", label: "Whatever eve called it" }), "Starting a helper");
});

test("titles clip to 80 characters on one line", () => {
  const long = titleFor({ name: "read_file", label: `Read ${"x".repeat(200)}` });
  assert.equal(long.length, 80);
  assert.ok(long.endsWith("…"));
  assert.ok(!long.includes("\n"));
  const mapped = titleFor({ name: "satellite_exec", label: `Run ${"y".repeat(200)}` });
  assert.equal(mapped.length, 80);
  assert.ok(mapped.startsWith("Running a command on a Satellite: "));
});

test("resultLine shows exit codes, prefers stderr on failure, and prefixes the duration", () => {
  const base = { startedAt: at(0), endedAt: at(3) };
  assert.equal(
    resultLine(call({ callId: "c1", ...base, output: { exitCode: 0, stdout: "first\nall good\n", stderr: "a warning" } })),
    "Done in 3s · exit 0 · all good",
  );
  assert.equal(
    resultLine(call({ callId: "c2", ...base, output: { exitCode: 1, stdout: "some output", stderr: "first error\nthe real error" } })),
    "Failed in 3s · exit 1 · the real error",
  );
  assert.equal(
    resultLine(call({ callId: "c3", ...base, output: { exitCode: 2, stdout: "only stdout", stderr: "" } })),
    "Failed in 3s · exit 2 · only stdout",
  );
  assert.equal(
    resultLine(call({ callId: "c4", output: { exitCode: 0, stdout: "", stderr: "only stderr" } })),
    "Done · exit 0 · only stderr",
  );
});

test("resultLine handles errors, plain text, other objects, and no output at all", () => {
  const base = { startedAt: at(0), endedAt: at(3) };
  assert.equal(resultLine(call({ callId: "e1", state: "failed", ...base, error: { message: "boom\nwent the job" } })), "Failed in 3s: boom went the job");
  assert.equal(resultLine(call({ callId: "e2", state: "failed", error: { message: "boom" } })), "Failed: boom");
  assert.equal(resultLine(call({ callId: "s1", ...base, output: "hello\n  wide   world" })), "Done in 3s: hello wide world");
  assert.equal(resultLine(call({ callId: "o1", ...base, output: { ok: true, count: 2 } })), 'Done in 3s: {"ok":true,"count":2}');
  assert.equal(resultLine(call({ callId: "n1", ...base })), "Done in 3s");
  assert.equal(resultLine(call({ callId: "n2" })), undefined);
  assert.equal(resultLine(call({ callId: "n3", startedAt: at(0), endedAt: at(90), output: "slow" })), "Done in 1m 30s: slow");
});

test("a cancelled or turned-down call says why on its row, and an error still wins", () => {
  const base = { startedAt: at(0), endedAt: at(3) };
  assert.equal(
    resultLine(call({ callId: "c1", state: "cancelled", ...base, reason: "the owner\nstopped it" })),
    "Failed in 3s: the owner stopped it",
  );
  assert.equal(resultLine(call({ callId: "r1", state: "rejected", reason: "approval declined" })), "Failed: approval declined");
  assert.equal(resultLine(call({ callId: "e1", state: "cancelled", reason: "turn ended", error: { message: "boom" } })), "Failed: boom");
  assert.equal(resultLine(call({ callId: "d1", ...base, reason: "not a failure" })), "Done in 3s");
});

test("resultLine clips long output and says so", () => {
  const line = resultLine(call({ callId: "long", startedAt: at(0), endedAt: at(3), output: "x".repeat(500) }));
  assert.ok(line);
  assert.ok(line.length <= 400, `length ${line.length}`);
  assert.ok(line.startsWith("Done in 3s: xxx"));
  assert.ok(line.endsWith("… (clipped)"));
});

test("inputPreview redacts secrets at any depth and clips to 200", () => {
  const preview = inputPreview({
    token: "tok-12345",
    nested: { password: "hunter2", keep: "yes" },
    list: [{ authorization: "Bearer abc", api_key: "k-1", cookie: "session=1", normal: 1 }],
  });
  assert.ok(preview);
  for (const secret of ["tok-12345", "hunter2", "Bearer abc", "k-1", "session=1"]) {
    assert.ok(!preview.includes(secret), secret);
  }
  assert.ok(preview.includes("…"));
  assert.ok(preview.includes("yes"));

  const long = inputPreview({ text: "y".repeat(400) });
  assert.ok(long);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith("…"));
  assert.equal(inputPreview("  a\n  b  "), "a b");

  // A credential under an innocent key, or in a bare string, is known by its shape.
  const token = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0"].join("");
  const shaped = inputPreview({ command: `GH_TOKEN=${token} gh pr list` });
  assert.ok(shaped && !shaped.includes(token) && shaped.includes("gh pr list"), shaped);
  assert.equal(inputPreview(`use ${token}`), "use …");
});

test("inputPreview returns undefined for empty inputs", () => {
  assert.equal(inputPreview(undefined), undefined);
  assert.equal(inputPreview(null), undefined);
  assert.equal(inputPreview({}), undefined);
  assert.equal(inputPreview([]), undefined);
  assert.equal(inputPreview("   "), undefined);
});

test("buildSteps orders model, reasoning, calls by start time, then the reply", () => {
  const steps = buildSteps({
    modelId: "some/model-1",
    thoughts: [{ id: "p1", text: "First thought here. Second thought follows.", startedAt: at(1) }],
    calls: [
      call({ callId: "late", startedAt: at(10) }),
      call({ callId: "early", startedAt: at(2) }),
      call({ callId: "hidden", hidden: true, startedAt: at(1) }),
      call({ callId: "control", kind: "control", startedAt: at(1) }),
      call({ callId: "skill", kind: "skill", startedAt: at(1) }),
      call({ callId: "agent", kind: "agent", name: "on_satellite", startedAt: at(5) }),
      call({ callId: "nostart" }),
    ],
  });
  assert.deepEqual(
    steps.map((s) => s.id),
    ["model", "reasoning:p1", "early", "agent", "late", "nostart", "reply"],
  );
  assert.deepEqual(steps[0], { id: "model", title: "Model: some/model-1", status: "complete" });
  assert.equal(steps[1].title, "Thought");
  assert.equal(steps[1].status, "complete");
  assert.equal(steps[1].details, "Second thought follows.");
  assert.equal(steps.at(-1)?.title, "Responding");
});

test("buildSteps carries a call's title, input preview, and result line", () => {
  const steps = buildSteps({
    calls: [
      call({
        callId: "c1",
        name: "satellite_exec",
        label: "Run df -h",
        startedAt: at(0),
        endedAt: at(3),
        input: { command: "df -h" },
        output: { exitCode: 0, stdout: "overlay 20G" },
      }),
    ],
  });
  const row = steps.find((s) => s.id === "c1");
  assert.equal(row?.title, "Running a command on a Satellite: df -h");
  assert.equal(row?.details, '{"command":"df -h"}');
  assert.equal(row?.output, "Done in 3s · exit 0 · overlay 20G");
});

test("buildSteps maps call states to step statuses", () => {
  const cases: Record<string, string> = {
    completed: "complete",
    failed: "error",
    rejected: "error",
    cancelled: "error",
    requested: "in_progress",
    running: "in_progress",
    approval: "in_progress",
    blocked: "in_progress",
  };
  for (const [state, status] of Object.entries(cases)) {
    const steps = buildSteps({ calls: [call({ callId: "c", state })] });
    assert.equal(steps.find((s) => s.id === "c")?.status, status, state);
  }
});

test("buildSteps moves the reply from pending to in progress to complete, and settled finishes leftovers", () => {
  assert.equal(buildSteps({ calls: [] }).at(-1)?.status, "pending");
  assert.equal(buildSteps({ calls: [], replyStarted: true }).at(-1)?.status, "in_progress");
  assert.equal(buildSteps({ calls: [], replyStarted: true, settled: true }).at(-1)?.status, "complete");
  assert.equal(buildSteps({ calls: [], settled: true, failed: true }).at(-1)?.status, "error");

  const settled = buildSteps({ calls: [call({ callId: "running", state: "running" })], settled: true });
  assert.equal(settled.find((s) => s.id === "running")?.status, "complete");

  const failed = buildSteps({ calls: [call({ callId: "running", state: "running" })], settled: true, failed: true });
  assert.equal(failed.find((s) => s.id === "running")?.status, "complete");
  assert.equal(failed.at(-1)?.status, "error");
});

test("buildSteps only shows a reasoning row when there is reasoning, with its last sentence clipped", () => {
  assert.ok(!buildSteps({ calls: [] }).some((s) => s.id.startsWith("reasoning")));
  assert.ok(!buildSteps({ calls: [], thoughts: [{ id: "p", text: "   " }] }).some((s) => s.id.startsWith("reasoning")));
  const long = `Some earlier thought. ${"z".repeat(300)}`;
  const row = buildSteps({ calls: [], thoughts: [{ id: "p", text: long }] }).find((s) => s.id === "reasoning:p");
  assert.ok(row?.details);
  assert.equal(row.details.length, 200);
  assert.ok(row.details.endsWith("…"));
});

test("each stretch of thinking gets its own row, among the calls, and the one still streaming shows as thinking", () => {
  const steps = buildSteps({
    thoughts: [
      { id: "p1", text: "Check the disk first.", startedAt: at(1) },
      { id: "p2", text: "The disk is fine. Now the logs.", startedAt: at(4) },
      { id: "p3", text: "Nothing in the logs either", live: true },
    ],
    calls: [call({ callId: "c1", startedAt: at(2) }), call({ callId: "c2", startedAt: at(5) })],
  });
  assert.deepEqual(
    steps.map((s) => [s.id, s.title, s.status]),
    [
      ["reasoning:p1", "Thought", "complete"],
      ["c1", "Reading conversation history", "complete"],
      ["reasoning:p2", "Thought", "complete"],
      ["c2", "Reading conversation history", "complete"],
      ["reasoning:p3", "Thinking", "in_progress"],
      ["reply", "Responding", "pending"],
    ],
  );
  assert.equal(steps[2]!.details, "Now the logs.");
  // A turn that settled mid-thought has nothing left thinking.
  const settled = buildSteps({ thoughts: [{ id: "p3", text: "still going", live: true }], calls: [], settled: true });
  assert.equal(settled.find((s) => s.id === "reasoning:p3")?.status, "complete");
});

const step = (n: number, over: Partial<Step> = {}): Step => ({ id: `s${n}`, title: `Step ${n}`, status: "complete", ...over });

test("planMessage titles running, done, and failed turns with formatted durations", () => {
  const steps = [step(1), step(2), step(3)];
  assert.equal(planMessage(steps, { ms: 12_000, running: true, failed: false }).text, "3 steps · working · 12s");
  assert.equal(planMessage(steps, { ms: 12_000, running: false, failed: false }).text, "3 steps · done in 12s");
  assert.equal(planMessage(steps, { ms: 12_000, running: false, failed: true }).text, "3 steps · failed after 12s");
  assert.equal(planMessage(steps, { ms: 45_000, running: true, failed: false }).text, "3 steps · working · 45s");
  assert.equal(planMessage(steps, { ms: 90_000, running: false, failed: false }).text, "3 steps · done in 1m 30s");
  assert.equal(planMessage(steps, { ms: -5, running: true, failed: false }).text, "3 steps · working · 0s");
});

test("planMessage builds one plan block of task cards with rich-text details and output", () => {
  const steps = [
    step(1, { status: "in_progress", details: "the input\npreview", output: "still\nrunning" }),
    step(2),
  ];
  const { text, blocks } = planMessage(steps, { ms: 3000, running: true, failed: false });
  assert.equal(blocks.length, 1);
  const block = blocks[0] as { type: string; title: string; tasks: Record<string, any>[] };
  assert.equal(block.type, "plan");
  assert.equal(block.title, text);
  assert.equal(block.tasks[0].type, "task_card");
  assert.equal(block.tasks[0].task_id, "s1");
  assert.equal(block.tasks[0].status, "in_progress");
  assert.deepEqual(block.tasks[0].details, {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "the input preview" }] }],
  });
  assert.deepEqual(block.tasks[0].output, {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "still running" }] }],
  });
  assert.equal(block.tasks[1].details, undefined);
});

test("planMessage caps shown rows at 30, with the dropped count first", () => {
  const steps = Array.from({ length: 35 }, (_, i) => step(i + 1));
  const block = planMessage(steps, { ms: 1000, running: false, failed: false }).blocks[0] as {
    title: string;
    tasks: Record<string, any>[];
  };
  assert.equal(block.title, "35 steps · done in 1s");
  assert.equal(block.tasks.length, 31);
  assert.deepEqual(block.tasks[0], { type: "task_card", task_id: "earlier", title: "5 earlier steps", status: "complete" });
  assert.equal(block.tasks[1].task_id, "s6");
  assert.equal(block.tasks.at(-1)?.task_id, "s35");

  const exact = planMessage(Array.from({ length: 30 }, (_, i) => step(i + 1)), { ms: 1000, running: true, failed: false })
    .blocks[0] as { tasks: Record<string, any>[] };
  assert.equal(exact.tasks.length, 30);
  assert.equal(exact.tasks[0].task_id, "s1");
});

test("the card is off only when B_STEPS_CARD says 0 or off", () => {
  const original = process.env.B_STEPS_CARD;
  try {
    delete process.env.B_STEPS_CARD;
    assert.equal(stepsEnabled(), true);
    process.env.B_STEPS_CARD = "1";
    assert.equal(stepsEnabled(), true);
    process.env.B_STEPS_CARD = "0";
    assert.equal(stepsEnabled(), false);
    process.env.B_STEPS_CARD = "OFF";
    assert.equal(stepsEnabled(), false);
  } finally {
    if (original === undefined) delete process.env.B_STEPS_CARD;
    else process.env.B_STEPS_CARD = original;
  }
});

test("turnTokens adds a turn's runs and rates them on generation time, not wall time", () => {
  const runs = [
    { usage: { inputTokens: 1000, outputTokens: 200 }, startedAt: at(0), endedAt: at(2) },
    { usage: { inputTokens: 300, outputTokens: 100 }, startedAt: at(5), endedAt: at(7) },
    { startedAt: at(8), endedAt: at(9) },
  ];
  assert.deepEqual(turnTokens(runs), { input: 1300, output: 300, perSecond: 75 });
  assert.equal(turnTokens([{ startedAt: at(0), endedAt: at(3) }]), undefined);
  assert.equal(turnTokens([]), undefined);
  // Without both ends of a run there is no rate to report, but the counts still stand.
  assert.deepEqual(turnTokens([{ usage: { inputTokens: 5, outputTokens: 0 } }]), { input: 5, output: 0 });
});

test("tokenText keeps the collapsed row short at every size", () => {
  assert.equal(tokenText(undefined), undefined);
  assert.equal(tokenText({ input: 812, output: 64, perSecond: 58 }), "812 in / 64 out / 58 tok/s");
  assert.equal(tokenText({ input: 999, output: 0 }), "999 in / 0 out");
  assert.equal(tokenText({ input: 1000, output: 4200, perSecond: 96 }), "1k in / 4.2k out / 96 tok/s");
  assert.equal(tokenText({ input: 12_300, output: 812, perSecond: 81 }), "12.3k in / 812 out / 81 tok/s");
  assert.equal(tokenText({ input: 140_000, output: 20_000, perSecond: 140 }), "140k in / 20k out / 140 tok/s");
});

test("mid-turn tokens say so far, and only then", () => {
  const tokens = { input: 12_300, output: 812, perSecond: 81 };
  assert.equal(tokenText(tokens, { live: true }), "12.3k in / 812 out so far / 81 tok/s");
  assert.equal(tokenText({ input: 400, output: 0 }, { live: true }), "400 in / 0 out so far");
  assert.equal(tokenText(tokens), "12.3k in / 812 out / 81 tok/s");
});

test("a working row counts the tokens so far, and a finished one reads as it does today", () => {
  const steps = buildSteps({ calls: [call({ callId: "c1", state: "running" })] });
  const tokens = { input: 12_300, output: 812, perSecond: 81 };
  const working = planTitle(steps, { ms: 12_000, running: true, failed: false }, tokens);
  assert.equal(working, "2 steps · working · 12s · 12.3k in / 812 out so far / 81 tok/s");
  assert.ok(working.length <= 150);
  assert.equal(planTitle(steps, { ms: 12_000, running: false, failed: false }, tokens), "2 steps · done in 12s · 12.3k in / 812 out / 81 tok/s");
});

test("a projection that can't be read costs the row its numbers, never the row", () => {
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    // A view eve doesn't know throws inside runs(); the read is guarded so nothing upstream sees it.
    assert.deepEqual(turnRuns({} as SessionView, "turn-1"), []);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /model runs/);
  // No runs means no usage, so the row keeps its steps and simply goes without numbers.
  const chunks = planChunks([{ id: "c1", title: "Running a command", status: "in_progress" }], { ms: 5000, running: true, failed: false }, turnTokens([]));
  assert.deepEqual(chunks, [
    { type: "plan_update", title: "1 step · working · 5s" },
    { type: "task_update", id: "c1", title: "Running a command", status: "in_progress" },
  ]);
});

test("planTitle carries the tokens after the duration, and clips rather than growing a second line", () => {
  const three = buildSteps({ calls: [] });
  assert.equal(planTitle(three, { ms: 12_000, running: false, failed: false }), "1 step · done in 12s");
  assert.equal(
    planTitle(three, { ms: 12_000, running: false, failed: false }, { input: 12_300, output: 812, perSecond: 81 }),
    "1 step · done in 12s · 12.3k in / 812 out / 81 tok/s",
  );
  assert.ok(planTitle(three, { ms: 12_000, running: true, failed: false }, { input: 12_300, output: 812 }).length <= 150);
});

test("planChunks puts the title first, then one plain-text chunk row per step", () => {
  const steps: Step[] = [
    { id: "model", title: "Model: test/model", status: "complete" },
    { id: "c1", title: "Running a command", status: "in_progress", details: "df -h", output: "Done in 3s" },
    { id: "c2", title: "Reading a file", status: "pending" },
    { id: "reply", title: "Responding", status: "pending" },
  ];
  const chunks = planChunks(steps, { ms: 5000, running: true, failed: false });
  assert.deepEqual(chunks[0], { type: "plan_update", title: "4 steps · working · 5s" });
  assert.deepEqual(chunks[1], { type: "task_update", id: "model", title: "Model: test/model", status: "complete" });
  assert.deepEqual(chunks[2], { type: "task_update", id: "c1", title: "Running a command", status: "in_progress", details: "df -h", output: "Done in 3s" });
  // A chunk has no pending status: a queued row shows as in progress until it settles.
  assert.equal(chunks[3].status, "in_progress");
  assert.equal(chunks[4].status, "in_progress");
  assert.equal(chunks.length, 5);
});
