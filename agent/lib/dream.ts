// The reading side of the dream: everything that was said in a window of time, packed into one
// document a very long-context model can read in a single pass.
//
// The dream used to reach conversations through memory__read_conversations, which returns at most a
// few hundred lines at a time — a keyhole, and a dream that can only see through a keyhole has to
// guess at what it missed. Savant reads up to 4M tokens in one request, so a dream can take a whole
// day (or several, on the deep pass) without summarizing it away first, and the notes then come from
// the source rather than from a summary of the source.

import { between, type TranscriptHit } from "./transcripts.js";

/** Four characters per token is close enough for sizing a prompt. */
const CHARS_PER_TOKEN = 4;

/** ~1.4M tokens: comfortably inside Savant's window and enough for a busy day. */
export const DEFAULT_MAX_CHARS = 5_600_000;

/** ~3.5M tokens, for the once-a-day deep pass. Still short of the 4M ceiling on purpose. */
export const DEEP_MAX_CHARS = 14_000_000;

/** Lines per database page while walking the window. */
const PAGE = 500;

/** Enough pages to cover a deep pass; the char budget normally stops us well before this. */
const MAX_PAGES = 800;

export type TranscriptWindow = {
  /** The requested start. */
  from: string;
  /** Timestamp of the last line actually included. */
  through: string;
  lines: number;
  chars: number;
  tokens: number;
  /** True when the budget ran out before the window did. */
  truncated: boolean;
  text: string;
};

/** One transcript row as a single readable line, keeping who said it and where. */
function asLine(hit: TranscriptHit) {
  const who = hit.role === "user" ? hit.author ?? "someone" : "b";
  const app = hit.app ? `${hit.app} ` : "";
  return `[${hit.at}] ${app}${who}: ${hit.text.replace(/\s+/g, " ").trim()}`;
}

/**
 * Reads everything said from `since` up to `until` (or now), oldest first, stopping at `maxChars`.
 *
 * `between` is inclusive at `since`, so consecutive pages overlap on their boundary row; rows are
 * deduped rather than stepped past, which would drop a line that shares a timestamp with another.
 */
export async function readWindow(opts: {
  since: string;
  until?: string | null;
  maxChars?: number;
}): Promise<TranscriptWindow> {
  const requested = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : DEFAULT_MAX_CHARS;
  const maxChars = Math.min(Math.max(requested, 20_000), DEEP_MAX_CHARS);
  const until = opts.until && opts.until.trim() ? opts.until : new Date().toISOString();

  const seen = new Set<string>();
  const kept: TranscriptHit[] = [];
  let chars = 0;
  let cursor = opts.since;
  let truncated = false;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const hits = await between({ since: cursor, until, limit: PAGE });
    if (!hits.length) break;

    let tookAny = false;
    for (const hit of hits) {
      const key = `${hit.at}|${hit.sessionId}|${hit.role}|${hit.text.length}|${hit.text.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = asLine(hit);
      if (chars + line.length > maxChars) {
        truncated = true;
        break;
      }
      kept.push(hit);
      chars += line.length + 1;
      tookAny = true;
    }
    if (truncated) break;

    const last = hits[hits.length - 1]!;
    // No forward progress, or the table simply ran out: either way the window is done.
    if (!tookAny || last.at <= cursor || hits.length < PAGE || last.at >= until) break;
    cursor = last.at;
  }

  const text = kept.map(asLine).join("\n");
  return {
    from: opts.since,
    through: kept.length ? kept[kept.length - 1]!.at : opts.since,
    lines: kept.length,
    chars,
    tokens: Math.round(chars / CHARS_PER_TOKEN),
    truncated,
    text,
  };
}

/** The message the dreamer receives: what the window is, then the window itself. */
export function briefFor(window: TranscriptWindow, opts: { deep: boolean }) {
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
