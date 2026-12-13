// The model's reasoning behind one of a worker's calls, kept with the step it explains.
//
// eve commits a run's reasoning as a `reasoning` content part when the run's stream ends, which is
// before its calls are cleared to run, so a call that has started can always find the thinking that
// asked for it. Parts belong to the run that wrote them, so a call is explained by its own run's
// reasoning and never by the run that came after it.
import { parts, type SessionView } from "eve/events";

/** Reasoning is stored flat: the step card renders it on one line under its step. */
export const THINKING_STORED = 1200;

const flatten = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The reasoning of one model run, flattened and cut to its end, which is what the run concluded
 * just before it made its call. Null when the run recorded none.
 */
export function thinkingFor(view: SessionView, runId: string | undefined): string | null {
  if (!runId) return null;
  const text = flatten(
    parts(view, { runId, kind: "reasoning" })
      .flatMap((part) => (typeof part.value === "string" ? [part.value] : []))
      .join(" "),
  );
  return text ? text.slice(-THINKING_STORED) : null;
}
