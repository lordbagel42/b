import { isScheduleAuth } from "eve/schedules";
import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import type { TranscriptWindow } from "../lib/dream.js";
import { isOwner } from "../lib/owner.js";

// The dream reads through a separate model on purpose. Thinking about a conversation and reading a
// week of conversations are different jobs: the first wants a fast chat model, the second wants the
// longest context available. So the reading happens on SubQ Savant (4M tokens, and free on the AI
// Gateway while that lasts) and the writing lands here, where memory's own tools live. b still talks
// on its normal model; nothing about a conversation changes.
//
// lib/dream.ts imports pg, and this tool wraps a workflow: a static import of it would pull Node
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
    "",
    "--- TRANSCRIPT ---",
    window.text,
  ].join("\n");
}

const dream = defineWorkflowTool({
  description:
    "Read a long stretch of your own conversations and get back what belongs in long-term memory. Use it in the dream: " +
    "it hands the whole window to a long-context reader (SubQ Savant) instead of paging through it a few hundred lines at a time. " +
    "Results come back as findings (new facts, likely corrections, contradictions, patterns), which you then apply with your memory tools. " +
    "Pass since as the last cursor and maxChars 0 for the default budget (~1.4M tokens), or a big number for a deep pass.",
  // All required: DeepSeek drops optional arguments. Empty string / 0 means "not given".
  inputSchema: z.object({
    since: z.string().describe('ISO time to read from, such as "2026-12-09T05:00:00Z". "" means the beginning of the record.'),
    until: z.string().describe('ISO time to stop at. "" means now.'),
    maxChars: z.number().int().min(0).describe("How much transcript to hand the reader. 0 uses the default (~1.4M tokens); the ceiling is ~3.5M."),
  }),
  availableInSubagents: false,
  label: { start: ({ since }) => `Dream: reading since ${since || "the beginning"}` },
  async serve(receive, ctx) {
    "use workflow";
    const first = await receive();
    const since = first.input.since.trim() || "2000-01-01T00:00:00Z";
    const pack = await gather(since, first.input.until, first.input.maxChars);
    if (!pack.lines) {
      ctx.reply({ lines: 0, through: pack.through, report: "", note: "Nothing was said in that window." });
      return;
    }

    const reader = ctx.agent("dreamer");
    const deep = first.input.maxChars >= 14_000_000 || pack.truncated || pack.tokens > 700_000;
    const response = await reader.send(briefFor(pack, { deep }), {
      signal: first.abortSignal,
    });
    const { status, reply, error } = await response.result();
    ctx.reply({
      lines: pack.lines,
      tokens: pack.tokens,
      through: status === "completed" && !error ? pack.through : since,
      truncated: pack.truncated,
      status,
      ...(error ? { error: error.message } : {}),
      report: reply ?? "",
    });
  },
});

/** Reading the transcripts is a database trip, so it runs as a step — the only door to pg. */
async function gather(since: string, until: string, maxChars: number): Promise<TranscriptWindow> {
  "use step";
  const { readWindow } = await import("../lib/dream.js");
  return readWindow({ since, until: until.trim() || null, maxChars });
}

// Only the owner, and the dream's own schedule, may spend a huge context window on this.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (!caller) return null;
  return isOwner(caller) || isScheduleAuth(caller) ? dream : null;
});
