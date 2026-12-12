import { defineTool } from "eve/tools";
import { z } from "zod";

// What the tool tells b when a report is not going to an engineer: it has the report itself.
const LOCAL_NEXT =
  "No engineer is taking reports right now. Hand this to a worker to diagnose and fix it (branch + PR), or fix it yourself, instead of waiting for a status update.";

export default defineTool({
  description:
    "Send a bug report or feature request to the engineer who builds you. Use it when something of yours breaks, " +
    "a tool fails in a way that looks like your bug, or someone asks for something you can't do yet and wants it. " +
    "Bugs get fixed and shipped quickly. Include what happened, what was expected, and any error text. " +
    "You get the report's id back, and a message in this conversation when its status changes (fixed, shipped, wontfix, needs-info). " +
    "Check my_reports first so you don't file something that's already open.",
  inputSchema: z.object({
    kind: z.enum(["bug", "feature"]),
    title: z.string().min(1).max(200),
    details: z.string().min(1).max(8000).describe("What happened or what's wanted, expected behavior, error messages, steps."),
  }),
  async execute({ kind, title, details }, ctx) {
    const caller = ctx.session.auth.current;
    const reports = await import("../lib/reports.js");
    // The owner's :bug: reaction files through the same function (lib/bug-reaction.ts).
    const filed = await reports.submitReport({
      kind,
      title,
      details,
      sessionId: ctx.session.id,
      auth: caller,
      idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
      where: ctx.channel?.metadata ?? null,
      signal: ctx.abortSignal,
    });
    // Local mode (B_REPORTS_LOCAL_UNTIL): nobody engineer-side is taking reports, so waiting for a
    // status update would be waiting for nothing. Say who has it and what to do next.
    const local =
      filed.delivered === "b"
        ? { next: LOCAL_NEXT }
        : filed.delivered === "factory"
          ? {
              next: "The repair factory owns this report. Check my_reports for progress or missing reproduction details. Do not start another repair.",
            }
          : filed.delivered === "triage"
            ? { next: "Filed for triage only. No automatic repair." }
            : {};
    if (caller?.attributes.role !== "owner") return { reported: true, id: filed.id, ...local };
    const stillOpen = (await reports.listReports(30))
      .filter((r) => r.status === "open" && r.id !== filed.id)
      .map((r) => ({ id: r.id, kind: r.kind, title: r.title }));
    return { reported: true, id: filed.id, ...local, stillOpen };
  },
});
