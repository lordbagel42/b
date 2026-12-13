import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { privateOwner } from "../lib/commitments.js";
import { ownerApproval } from "../lib/owner.js";

const release = defineTool({
  description:
    "Request owner approval to publish a Sandbox-verified patch awaiting review. Copy the report ID and full commit from my_reports. Approval queues a release, not confirmation that it shipped.",
  inputSchema: z.object({ id: z.string().regex(/^r_[a-f0-9]{10}$/), commit: z.string().regex(/^[a-f0-9]{40}$/) }),
  availableInSubagents: false,
  approval: {
    ...ownerApproval(),
    prompt: ({ input }) => `Publish ${input.id} to b’s production main? Review https://github.com/lordbagel42/b/commit/${input.commit}`,
  },
  async execute({ id, commit }, ctx) {
    if (!privateOwner(ctx) || process.env.VERCEL_ENV !== "production" || process.env.B_REPAIR_INTAKE === "off")
      return { error: "Release requires a private owner chat and an active production factory." };
    const { reportsDb } = await import("../lib/reports.js");
    const result = await (
      await reportsDb()
    ).query(
      `with approved as (
        update b_repair set phase='approved',notified=false,updated_at=now(),lease_until=null
        where report_id=$1 and phase='awaiting-approval' and evidence->>'candidate'=$2 and lease is null
          and (evidence->>'started')::bigint > extract(epoch from now() - interval '45 minutes') * 1000
        returning report_id
      ) update b_report set status='open',note='Approved. Waiting for production checks.',updated_at=now()
        where id in (select report_id from approved)`,
      [id, commit],
    );
    return result.rowCount === 1
      ? { queued: true }
      : { error: "No matching pending patch. Check my_reports for its current status and expiry." };
  },
});

export default defineDynamic((ctx) => (privateOwner(ctx) ? release : null));
