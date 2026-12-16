import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { privateOwner } from "../lib/commitments.js";

// A factory job keeps its workspace and fx session after it stops for input, like an Amp thread
// waiting for a reply. This continues that same session instead of filing a new report.
const answer = defineTool({
  description:
    "Reply to your software factory on one of its jobs that needs attention: answer its question, give missing details, or ask it to change its approach. " +
    "It continues in the same workspace with its full context. Copy the report ID from my_reports.",
  inputSchema: z.object({ id: z.string().regex(/^r_[a-f0-9]{10}$/), message: z.string().trim().min(1).max(8000) }),
  availableInSubagents: false,
  async execute({ id, message }, ctx) {
    if (!privateOwner(ctx) || process.env.VERCEL_ENV !== "production" || process.env.B_REPAIR_INTAKE !== "on")
      return { error: "Replying requires a private owner chat and an active production factory." };
    const { reportsDb } = await import("../lib/reports.js");
    const result = await (
      await reportsDb()
    ).query(
      `with resumed as (
        update b_repair set phase='reply',evidence=evidence||jsonb_build_object('reply',$2::text),notified=false,updated_at=now(),lease_until=null
        where report_id=$1 and phase in ('needs-info','awaiting-approval') and lease is null and evidence ? 'runs'
          -- A job that published or rolled back needs production and main reconciled first, not more code.
          and not evidence ? 'since' and not evidence ? 'rollback'
        returning report_id
      ) update b_report set status='open',note='Continuing with your reply.',updated_at=now()
        where id in (select report_id from resumed)`,
      [id, message],
    );
    return result.rowCount === 1
      ? { continued: true }
      : { error: "No paused factory job with that ID. Check my_reports; a job without a workspace needs a new report." };
  },
});

export default defineDynamic((ctx) => (privateOwner(ctx) && process.env.B_REPAIR_INTAKE === "on" ? answer : null));
