// Re-derives report titles that were stored clipped.
//
// The owner's :bug: reaction used to cut a report's title to 80 characters on the way in, so a long
// Slack message became a title like "...edit history, and…". The cut text was never lost: the same
// message body is in the report's `details`, written by reportDetails() (lib/bug-reaction.ts) as
//
//   Filed from raygen's :bug: reaction on a Slack message.
//
//   Message from sam <@U123> in C123:
//   the whole message, starting on this line
//   and going on for as many lines as it likes
//
//   Thread root: ...
//   Permalink: ...
//
// so the titles can be recomputed from the message text between that "Message from …" line and the
// next blank line. It is for the owner to run once, by hand, against the reports route
// (POST /eve/v1/reports/backfill-titles) to repair r_9ce7ba7636 and any sibling; running it again
// changes nothing.
import { NO_TEXT, reportTitle } from "./bug-reaction.js";
import { reportsDb } from "./reports.js";

const ELLIPSIS = "…";

/** The header reportDetails() writes above the message body. */
const MESSAGE_HEADER = /^Message from .+ in .+:$/;

/**
 * The message text out of a report's `details`, or undefined when it isn't a :bug: reaction report.
 * Reads the lines between the "Message from …" header and the next blank line. details is capped at
 * 8000 characters when it is written, so a very long message comes back cut off, never mangled: the
 * head is what was kept, and the first line is always in it.
 */
export function messageTextFromDetails(details: string): string | undefined {
  const lines = details.split("\n");
  const start = lines.findIndex((line) => MESSAGE_HEADER.test(line.trim()));
  if (start < 0) return undefined;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break;
    body.push(line);
  }
  const text = body.join("\n").trim();
  // The placeholder reportDetails writes for a message with no text is not a title.
  if (!text || text === NO_TEXT) return undefined;
  return text;
}

/**
 * What the title should be for a stored report, or undefined when there's nothing to go on: not a
 * reaction report (no message text in details), or the recomputed title is the same as the stored
 * one (so a message that really does end in an ellipsis settles after one pass).
 */
export function recomputedTitle(row: { title: string; details: string }): string | undefined {
  const text = messageTextFromDetails(row.details);
  if (!text) return undefined;
  const title = reportTitle(text);
  return title === row.title ? undefined : title;
}

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Rewrites every report title that ends in an ellipsis, from the message text in its details. Rows
 * whose text can't be parsed are left alone, and so is any row whose title doesn't end in an
 * ellipsis, so a second run changes nothing. Returns the ids it changed.
 */
export async function backfillReportTitles(database?: Queryable): Promise<{ changed: string[]; scanned: number }> {
  const query = database ?? (await reportsDb());
  const { rows } = await query.query(`select id, title, details from b_report where right(title, 1) = $1`, [ELLIPSIS]);
  const changed: string[] = [];
  for (const row of rows) {
    const title = recomputedTitle(row as { title: string; details: string });
    if (title === undefined) continue;
    // Only the title: updated_at is left alone, because fixing a clipped title isn't news about the
    // report and it decides the order in my_reports and the mission-control log.
    await query.query(`update b_report set title = $2 where id = $1`, [row.id, title]);
    changed.push(row.id);
  }
  return { changed, scanned: rows.length };
}
