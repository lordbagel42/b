// Slack caps one task_update chunk at 256 characters, its own keys, id and status included, and
// refuses the whole append when a row goes over. That refusal is the `*_too_long` error that reached
// `content.completed → appendSteps → updateLiveSteps`, and a refused append cost the live step list
// for the rest of the session. A satellite row is the shape that trips it: a clipped input preview
// plus a clipped result line, both far bigger than one chunk. agent/lib/cards/steps-card.ts fits every row
// to the cap before Slack ever sees it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { planChunks, type Step, type StepChunk } from "../agent/lib/cards/steps-card.ts";

const chunkLength = (chunk: unknown) => JSON.stringify(chunk).length;

test("every chunk fits Slack's 256-character cap", () => {
  const steps: Step[] = [
    { id: "model", title: "Model: deepseek/deepseek-v4.1-flash", status: "complete" },
    {
      id: "call_1",
      title: "Running a command on a Satellite",
      status: "in_progress",
      details: `{"command":"${"df -h | head -40 ".repeat(12)}"}`,
      output: `Done in 12s · exit 0 · ${"overlay 20G / 40G used ".repeat(19)}END-OF-THE-TAIL`,
    },
    { id: "call_2", title: `Reading ${"a very long file name ".repeat(14)}`, status: "complete" },
    { id: "reply", title: "Responding", status: "pending" },
  ];
  const chunks = planChunks(steps, { ms: 12_000, running: true, failed: false }, { input: 12_300, output: 812, perSecond: 81 });
  for (const chunk of chunks) assert.ok(chunkLength(chunk) <= 256, `${chunkLength(chunk)}: ${JSON.stringify(chunk)}`);
});

test("a row too long for one chunk keeps its title, the start of its input, and both ends of its result", () => {
  const output = `Done in 12s · exit 0 · ${"noise ".repeat(60)}THE-REAL-END`;
  const details = `{"command":"${"x".repeat(300)}"}`;
  const row = planChunks([{ id: "c1", title: "Running a command", status: "complete", details, output }], {
    ms: 12_000,
    running: false,
    failed: false,
  })[1] as Extract<StepChunk, { type: "task_update" }>;

  assert.equal(row.title, "Running a command");
  assert.ok(row.details);
  assert.ok(row.details.length < details.length);
  assert.ok(row.details.startsWith('{"command":"xxx'), row.details);
  assert.ok(row.details.endsWith("…"), row.details);
  assert.ok(row.output);
  assert.ok(row.output.length < output.length);
  assert.ok(row.output.startsWith("Done in 12s · exit 0 · noise"), row.output);
  assert.ok(row.output.includes(" … "), row.output);
  assert.ok(row.output.endsWith("THE-REAL-END"), row.output);
});

test("a row that already fits is sent exactly as it is", () => {
  const row = planChunks([{ id: "c1", title: "Reading a file", status: "complete", details: "path/a.ts", output: "Done in 3s" }], {
    ms: 3000,
    running: false,
    failed: false,
  })[1];
  assert.deepEqual(row, {
    type: "task_update",
    id: "c1",
    title: "Reading a file",
    status: "complete",
    details: "path/a.ts",
    output: "Done in 3s",
  });
});
