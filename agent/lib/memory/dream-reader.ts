import type { TranscriptWindow } from "./dream.js";
import { DEEPSEEK_MODEL_ID } from "../models/models.js";

export const alternateModel = DEEPSEEK_MODEL_ID;

// The workflow driver can run this without importing pg. A fresh child for each slice
// keeps a previous window out of the next child's context. Bound spend per run.
export async function readDream(
  pack: TranscriptWindow,
  read: (window: TranscriptWindow, model?: string) => Promise<string | null>,
  signal: AbortSignal,
) {
  async function attempt(window: TranscriptWindow, model?: string) {
    signal.throwIfAborted();
    try {
      const report = await read(window, model);
      return report?.trim() || null;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }
  const report = pack.lines ? await attempt(pack) : null;
  if (report || !pack.lines) {
    return {
      status: report || !pack.truncated ? "completed" : "failed",
      through: pack.through,
      lines: pack.lines,
      truncated: pack.truncated,
      report: report ?? "",
      fallback: false,
    };
  }

  const lines = pack.text.split("\n");
  const reports: string[] = [];
  let through = pack.from;
  let offset = 0;
  while (offset < lines.length && reports.length < 4) {
    let end = offset;
    let chars = 0;
    while (end < lines.length && end - offset < Math.ceil(lines.length / 2)) {
      const next = lines[end]!.length + 1;
      if (chars + next > 240_000) break;
      chars += next;
      end++;
    }
    if (end === offset) break;
    const last = lines[end - 1]!.match(/^\[([^\]]+)\]/)?.[1];
    if (!last || !Number.isFinite(Date.parse(last))) break;
    const part = await attempt(
      {
        from: through,
        through: last,
        lines: end - offset,
        chars,
        tokens: Math.round(chars / 4),
        truncated: end < lines.length || pack.truncated,
        text: lines.slice(offset, end).join("\n"),
      },
      alternateModel,
    );
    if (!part) break; // never cross a hole in coverage
    reports.push(part);
    through = last;
    offset = end;
  }
  return {
    status: !offset ? "failed" : offset < lines.length ? "partial" : "completed",
    through,
    lines: offset,
    truncated: offset < lines.length || pack.truncated,
    report: reports.join("\n\n"),
    fallback: true,
  };
}
