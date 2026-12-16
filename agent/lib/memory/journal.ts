// Saving what a long session found before compaction summarizes it away, like OpenClaw's
// pre-compaction memory flush. Transcripts already keep everything people and b said, so what's at
// risk is what only tool calls held: entity IDs, hosts and paths, the exact call that finally worked,
// what failed and why. One long-context call reads the history about to be compacted and appends
// what's worth keeping to journal/<date>.md, which the dream folds into notes.

import { DEEPSEEK_MODEL_ID } from "../models/models.js";

type Part = { type?: string; text?: string; toolName?: string; input?: unknown; output?: { value?: unknown } };
type Message = { role: string; content: unknown };

const MODEL = DEEPSEEK_MODEL_ID;
// About 200K tokens: the newest end of the history, where the unsaved work is.
const MAX_CHARS = 800_000;
// Hard ceiling on generation length. Eight production fires of 2026-12-12 04:57-05:23Z produced
// 975, 3,754, 3,775, 3,993, 7,879, 8,036 and 16,709 output tokens for successful saves, plus one
// runaway at 33,363 (output/input ratio 4.0 against 0.12-0.40 for the real ones). 20,000 clears
// the largest real fire with headroom and still bounds the runaway case to about 52s instead of
// 88s, awaited on the turn's critical path. The 90s abort stays, and a finish:"length" fire is
// visible in the journal_flush line.
export const MAX_OUTPUT_TOKENS = 20_000;
// Per-session cooldown between real flushes. Measured in production on 2026-12-12 (session
// wrun_41M9MA2N8G0GW4EJD3QZ7EF1B4): five compactions fired in 13 minutes, logging 173 s of
// awaited flush model time, with duplicate fires 1 to 4 minutes apart largely re-saving what
// the previous fire had already written into the journal. Stored per session in Postgres,
// because a process-local map cannot span the turns of one session (each turn can land on a
// different Vercel instance).
export const FLUSH_COOLDOWN_MS = 5 * 60_000;

const SCHEMA = `create table if not exists journal_flush (session_id text primary key, at timestamptz not null);`;

async function flushPool() {
  const { db } = await import("../db.js");
  return db("journal-flush", SCHEMA);
}

/** When this session last armed the cooldown, in ms, or undefined. Degrades open: any failure reads as no cooldown. */
async function lastFlushMs(sessionId: string): Promise<number | undefined> {
  try {
    const pool = await flushPool();
    const { rows } = await pool.query(`select at from journal_flush where session_id = $1`, [sessionId]);
    const at: unknown = rows[0]?.at;
    if (at === undefined || at === null) return undefined;
    const ms = at instanceof Date ? at.getTime() : typeof at === "number" ? at : new Date(at as string).getTime();
    return Number.isFinite(ms) ? ms : undefined;
  } catch {
    // Postgres down or misconfigured: carry on and flush, never block the turn on the cooldown.
    return undefined;
  }
}

/** Arms the cooldown for this session. Failures are ignored so the flush result is unchanged. */
async function armFlushCooldown(sessionId: string) {
  try {
    const pool = await flushPool();
    await pool.query(`insert into journal_flush (session_id, at) values ($1, $2) on conflict (session_id) do update set at = excluded.at`, [
      sessionId,
      new Date(Date.now()),
    ]);
  } catch {
    // Best effort only: a lost arm just means the next compaction may flush again.
  }
}

/** Clears flush cooldowns. For tests only. */
export async function __resetFlushCooldowns() {
  try {
    const pool = await flushPool();
    await pool.query(`delete from journal_flush`);
  } catch {
    // No durable store to clear (e.g. Postgres unavailable in a test stub).
  }
}

const clip = (value: unknown, max: number) => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** The history as plain lines, tool calls and results included, newest kept when it's too long. */
export function historyText(messages: readonly Message[]) {
  const lines = messages.flatMap((m) => {
    if (typeof m.content === "string") return [`${m.role}: ${clip(m.content, 4_000)}`];
    if (!Array.isArray(m.content)) return [];
    return (m.content as Part[]).flatMap((p) => {
      if (p.type === "text" && p.text) return [`${m.role}: ${clip(p.text, 4_000)}`];
      if (p.type === "tool-call") return [`call ${p.toolName}: ${clip(p.input, 2_000)}`];
      if (p.type === "tool-result") return [`result ${p.toolName}: ${clip(p.output?.value, 3_000)}`];
      return [];
    });
  });
  const text = lines.join("\n");
  return text.length > MAX_CHARS ? text.slice(-MAX_CHARS) : text;
}

export async function flush(session: { id: string; who: string }, messages: readonly Message[], signal?: AbortSignal) {
  const startedAt = Date.now();
  let chars = 0;
  let modelMs: number | undefined;
  let writeMs: number | undefined;
  let modelStartedAt: number | undefined;
  let writeStartedAt: number | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let totalTokens: number | undefined;
  let finishReason: string | undefined;
  // One journal_flush line per exit, so the model call and the repo write stop being one silent
  // gap. Like the pre_model line, this is what makes the cost queryable later. Never throws.
  const log = (outcome: "short" | "nothing" | "saved" | "unsaved" | "error" | "cooldown") => {
    try {
      console.log(
        "journal_flush " +
          JSON.stringify({
            ms: Date.now() - startedAt,
            chars,
            outcome,
            ...(modelMs !== undefined ? { modelMs } : {}),
            ...(writeMs !== undefined ? { writeMs } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(finishReason !== undefined ? { finish: finishReason } : {}),
          }),
      );
    } catch {
      // The log line is never worth breaking the flush for.
    }
  };
  try {
    const lastFlush = await lastFlushMs(session.id);
    if (lastFlush !== undefined && startedAt - lastFlush < FLUSH_COOLDOWN_MS) {
      log("cooldown");
      return null;
    }
    const text = historyText(messages);
    chars = text.length;
    if (text.length < 2_000) {
      log("short");
      return null;
    }
    const { generateText } = await import("ai");
    modelStartedAt = Date.now();
    const {
      text: found,
      usage,
      finishReason: doneFinishReason,
    } = await generateText({
      model: MODEL,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(90_000)]),
      system: `This is b's working history from one long session, about to be compacted into a short summary. People's and b's words are kept elsewhere; tool calls and their results are not. Write down what b would need in a later session and could only find again by redoing the work:
- names, IDs, hosts, paths, and settings b found (an entity ID, which machine runs what)
- the exact call or command that finally worked, and what didn't and why
- decisions made and things left unfinished

One self-contained bullet per fact, with enough context to make sense alone. No chit-chat, no narration, no secrets, tokens, passwords, or keys. If nothing is worth keeping, reply with exactly NOTHING.`,
      prompt: text,
    });
    modelMs = Date.now() - modelStartedAt;
    // Arm the cooldown now that the model call returned, before the outcome is known, so
    // saved, unsaved and nothing all count as a real flush (short, error and cooldown do not).
    await armFlushCooldown(session.id);
    inputTokens = typeof usage?.inputTokens === "number" ? usage.inputTokens : undefined;
    outputTokens = typeof usage?.outputTokens === "number" ? usage.outputTokens : undefined;
    totalTokens = typeof usage?.totalTokens === "number" ? usage.totalTokens : undefined;
    finishReason = doneFinishReason;
    const bullets = found.trim();
    if (!bullets || bullets === "NOTHING") {
      log("nothing");
      return null;
    }

    writeStartedAt = Date.now();
    const repo = await import("./memory-repo.js");
    const day = new Date().toISOString().slice(0, 10);
    const path = `journal/${day}.md`;
    const entry = `\n## ${new Date().toISOString().slice(11, 16)}Z, ${session.who}, session ${session.id}\n\n${bullets}\n`;
    // Two sessions can compact at once; a stale sha means re-read and append again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = await repo.readFile(path, signal);
      const content = file
        ? `${file.content.trimEnd()}\n${entry}`
        : `# Journal ${day}\n\nWhat long sessions found before compaction. The dream folds these into notes.\n${entry}`;
      try {
        const saved = await repo.writeFile(path, content, `Journal: what session ${session.id} found before compaction`, file?.sha, signal);
        writeMs = Date.now() - writeStartedAt;
        log("saved");
        return saved;
      } catch (error) {
        if (attempt === 2 || !/HTTP (409|422)/.test(String(error))) throw error;
      }
    }
    writeMs = Date.now() - writeStartedAt;
    log("unsaved");
    return null;
  } catch (error) {
    if (modelMs === undefined && modelStartedAt !== undefined) modelMs = Date.now() - modelStartedAt;
    if (writeMs === undefined && writeStartedAt !== undefined) writeMs = Date.now() - writeStartedAt;
    log("error");
    throw error;
  }
}
