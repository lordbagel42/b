import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description:
    "Record a bug or requested feature of yours. Use it when something of yours breaks, a tool fails in a way that looks like your bug, " +
    "or someone asks for something you can't do yet and wants it. Your daily self-improvement run reads every open report, reproduces it, " +
    "and opens a draft PR for your owner to merge when it can. Include expected behavior, reproduction steps and acceptance criteria. " +
    "Omit secrets, private transcripts and identifiers. Filing does not mean it shipped. " +
    "Check my_reports first so you don't file something that's already open.",
  inputSchema: z.object({
    kind: z.enum(["bug", "feature"]),
    title: z.string().min(1).max(200),
    details: z.string().min(1).max(8000).describe("What happened or what's wanted, expected behavior, error messages, steps."),
  }),
  async execute({ kind, title, details }, ctx) {
    const caller = ctx.session.auth.current;
    const reports = await import("../lib/reports.js");
    // The owner's :bug: reaction files through the same function (lib/slack/bug-reaction.ts).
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
    const next =
      "Recorded. The next daily self-improvement run picks it up; my_reports shows its draft PR, merge, or the reason it was closed. Don't fix it yourself or file it again.";
    if (caller?.attributes.role !== "owner") return { reported: true, id: filed.id, next };
    const stillOpen = (await reports.listReports(30))
      .filter((r) => r.status === "open" && r.id !== filed.id)
      .map((r) => ({ id: r.id, kind: r.kind, title: r.title }));
    return { reported: true, id: filed.id, next, stillOpen };
  },
});
