// A report's status change goes to two audiences with the same report and different needs. The
// conversation that filed it gets b, who has to act on the change, so it gets the bracket header and
// the "tell whoever you promised" instruction. The owner's Slack DM gets a person who just wants to
// know what happened, so it gets a short status they can read in one look and nothing else.
//
// The owner's copy is standard markdown, not Slack's mrkdwn: outbound.post() sends it as
// `markdown_text`, which Slack parses as ordinary markdown. So bold is **two asterisks** (one pair
// would be italic there) and a `> ` line is a blockquote.
import type { Report, Status } from "./reports.js";

// One emoji per status in lib/reports.ts STATUSES, so the line reads at a glance. Unicode rather
// than `:shortcode:` on purpose: markdown_text is Slack's standard-markdown surface, where a
// shortcode that isn't expanded shows up literally, and a literal `:white_check_mark:` looks broken.
// These are the plain Slack emoji, not Hack Club's custom ones.
const EMOJI: Record<Status, string> = {
  open: "⏳",
  fixed: "🔧",
  shipped: "✅",
  wontfix: "🚫",
  "needs-info": "❓",
  duplicate: "🔁",
};

/** A note longer than this is cut at a word boundary: the owner gets the gist, not the log. */
export const NOTE_LIMIT = 500;

/** The emoji for a status, with a neutral one for anything the DB somehow holds that we don't know. */
export function statusEmoji(status: Status | string): string {
  return EMOJI[status as Status] ?? "❔";
}

/** The note trimmed to `limit` on a word boundary, ending in a real ellipsis when it was cut. */
export function trimNote(note: string, limit: number = NOTE_LIMIT): string {
  const text = note.trim();
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const space = head.lastIndexOf(" ");
  // Only break on a space if one is reasonably far in; otherwise a long unbroken word stays cut.
  const cut = (space > limit / 2 ? head.slice(0, space) : head).trimEnd();
  return `${cut}…`;
}

/** What b reads in the conversation that filed the report: the status, and what to do about it. */
export function conversationUpdate(report: Report): string {
  return [
    `[your ${report.kind === "bug" ? "bug report" : "feature request"} ${report.id} "${report.title}" is now ${report.status}]`,
    report.note ? `What changed: ${report.note}` : "",
    "If you told someone you'd let them know, tell them now. If it was a fix, retry what failed before saying it works.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * What the owner reads in their Slack DM: status line, the report's title in full, then the note as
 * a quote. No instruction line (that one is for b), no clipping the title mid-word.
 */
export function ownerUpdate(report: Report): string {
  const lines = [`${statusEmoji(report.status)} **${report.status}** · \`${report.id}\``, report.title.trim()];
  const note = report.note ? trimNote(report.note) : "";
  if (note) lines.push("", ...note.split("\n").map((line) => (line.trim() ? `> ${line.trim()}` : ">")));
  return lines.join("\n");
}
