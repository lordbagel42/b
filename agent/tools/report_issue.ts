import { defineTool } from "eve/tools";
import { z } from "zod";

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
    const url = process.env.B_ISSUE_WEBHOOK_URL;
    if (!url) throw new Error("Issue reporting isn't configured (B_ISSUE_WEBHOOK_URL is missing).");
    const caller = ctx.session.auth.current;
    const reports = await import("../lib/reports.js");
    const id = await reports.fileReport({ kind, title, details, sessionId: ctx.session.id, auth: caller });
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `${ctx.session.id}:${ctx.callId}` },
      body: JSON.stringify({
        id,
        kind,
        title,
        details,
        sessionId: ctx.session.id,
        reporter: caller ? `${caller.authenticator}:${caller.principalId} (${caller.attributes.role ?? "unknown"})` : "unknown",
        where: ctx.channel?.metadata ?? null,
      }),
      signal: ctx.abortSignal,
    });
    if (!response.ok) throw new Error(`Report failed: HTTP ${response.status}`);
    if (caller?.attributes.role !== "owner") return { reported: true, id };
    const stillOpen = (await reports.listReports(30)).filter((r) => r.status === "open" && r.id !== id).map((r) => ({ id: r.id, kind: r.kind, title: r.title }));
    return { reported: true, id, stillOpen };
  },
});
