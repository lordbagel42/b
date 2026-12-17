import { isScheduleAuth } from "eve/schedules";
import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import type { TranscriptWindow } from "../lib/memory/dream.js";
import { readDream } from "../lib/memory/dream-reader.js";
import { isOwner } from "../lib/owner.js";

// The dream reads through a separate model on purpose. Thinking about a conversation and reading a
// week of conversations are different jobs: the first wants a fast chat model, the second wants the
// longest context available. So the reading happens on Kimi K3.1 Pro (1M tokens, covered by the Token
// Pass) and the writing lands here, where memory's own tools live. b still talks
// on its normal model; nothing about a conversation changes.
//
// lib/memory/dream.ts imports pg, and this tool wraps a workflow: a static import of it would pull Node
// builtins into the workflow driver body and fail the build. So it is reached only through the
// dynamic import inside gather, which is a step. Keep this file free of database imports.

/** The message the dreamer receives: what the window is, then the window itself. */
function briefFor(window: TranscriptWindow, opts: { deep: boolean }) {
  return [
    `A dream run. Window: ${window.from} to ${window.through}.`,
    `${window.lines} lines, about ${window.tokens.toLocaleString()} tokens, ${opts.deep ? "deep pass" : "routine pass"}.`,
    window.truncated
      ? "The window was cut short by the size budget, so it does not reach the present; say so in your report."
      : "The window reaches the present.",
    opts.deep
      ? "This is the deep pass: be thorough, and prefer completeness over brevity."
      : "This is a routine pass: report only what a note would still say in a month.",
    "Copy the place and session IDs from each cited line. If nothing qualifies, reply 'No durable findings.'",
    "",
    "--- TRANSCRIPT ---",
    window.text,
  ].join("\n");
}

const dream = defineWorkflowTool({
  description:
    "Read a long stretch of your own conversations and get back what belongs in long-term memory. Use it in the dream: " +
    "it hands the whole window to a long-context reader (Kimi K3.1 Pro) instead of paging through it a few hundred lines at a time. " +
    "Results come back as findings (new facts, likely corrections, contradictions, patterns), which you then apply with your memory tools. " +
    "Pass since as the last cursor and maxChars 0 for the default budget. Scheduled runs select the daily lookback automatically.",
  // All required: DeepSeek drops optional arguments. Empty string / 0 means "not given".
  inputSchema: z.object({
    since: z.string().describe('ISO time to read from, such as "2026-12-09T05:00:00Z". "" means the beginning of the record.'),
    until: z.string().describe('ISO time to stop at. "" means now.'),
    maxChars: z
      .number()
      .int()
      .min(0)
      .describe("How much transcript to hand the reader. 0 uses the default (~600K tokens); the ceiling is ~900K."),
  }),
  availableInSubagents: false,
  label: { start: ({ since }) => `Dream: reading since ${since || "the beginning"}` },
  async serve(receive, ctx) {
    "use workflow";
    const first = await receive();
    const since = first.input.since.trim() || "2000-01-01T00:00:00Z";
    const { pack, lagAlert, run, deepDay, deep } = await gather(
      since,
      first.input.until,
      first.input.maxChars,
      first.callId,
      ctx.session.auth.current,
    );
    const result = await readDream(
      pack,
      async (window, model) => {
        const reader = model ? ctx.agent("dreamer", { model }) : ctx.agent("dreamer");
        const response = await reader.send(briefFor(window, { deep }), { signal: first.abortSignal });
        const { status, reply, error } = await response.result();
        return status === "completed" && !error ? (reply ?? null) : null;
      },
      first.abortSignal,
    );
    if (run) await stage(run, result.status === "completed" && result.truncated ? "partial" : result.status, result.through, deepDay);
    ctx.reply({ ...result, run, lagAlert, deep, tokens: pack.tokens });
  },
});

/** Reading the transcripts is a database trip, so it runs as a step — the only door to pg. */
async function gather(since: string, until: string, maxChars: number, callId: string, auth: Parameters<typeof isScheduleAuth>[0]) {
  "use step";
  const run = isScheduleAuth(auth) ? callId : null;
  const { readWindow, DEEP_MAX_CHARS } = await import("../lib/memory/dream.js");
  const { startDream } = await import("../lib/memory/dream-progress.js");
  const start = run ? await startDream(since, run) : { since, maxChars, lagAlert: null, deepDay: null };
  const pack = await readWindow({ since: start.since, until: run ? null : until.trim() || null, maxChars: start.maxChars });
  const deep = run ? !!start.deepDay : maxChars >= DEEP_MAX_CHARS || pack.truncated || pack.tokens > 450_000;
  return { pack, lagAlert: start.lagAlert, run, deepDay: start.deepDay, deep };
}

async function stage(run: string, status: string, through: string, deepDay: string | null) {
  "use step";
  const { stageDream } = await import("../lib/memory/dream-progress.js");
  await stageDream(run, status, through, deepDay);
}

// Only the owner, and the dream's own schedule, may spend a huge context window on this.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (!caller) return null;
  return isOwner(caller) || isScheduleAuth(caller) ? dream : null;
});
