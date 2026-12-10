import { defineChannel, POST } from "eve/channels";
import { z } from "zod";

import { bearerMatches } from "../lib/owner";
import { setStatus, STATUSES } from "../lib/reports.js";

// Where the engineer fixing b's reports marks them fixed, shipped, and so on. Each change goes back
// to the conversation that filed the report, or to the owner's Slack DM once that has ended.
// Authenticated with B_REPORTS_TOKEN as a bearer token.
const update = z.object({ status: z.enum(STATUSES), note: z.string().max(2000).optional() });

export default defineChannel({
  routes: [
    POST("/eve/v1/reports/:id", async (request, { params, attachSession }) => {
      if (!bearerMatches(request, process.env.B_REPORTS_TOKEN)) return new Response("unauthorized", { status: 401 });
      const parsed = update.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: `status must be one of ${STATUSES.join(", ")}` }, { status: 400 });
      const report = await setStatus(params.id!, parsed.data.status, parsed.data.note ?? null);
      if (!report) return Response.json({ error: "no such report" }, { status: 404 });

      const text = [
        `[your ${report.kind === "bug" ? "bug report" : "feature request"} ${report.id} "${report.title}" is now ${report.status}]`,
        report.note ? `What changed: ${report.note}` : "",
        "If you told someone you'd let them know, tell them now. If it was a fix, retry what failed before saying it works.",
      ]
        .filter(Boolean)
        .join("\n");
      try {
        // A report filed from a Slack reaction has no conversation to answer in; the owner hears instead.
        if (!report.sessionId) throw new Error("no filing conversation");
        await attachSession(report.sessionId).send(text, { auth: report.auth as never });
        return Response.json({ ok: true, delivered: "conversation" });
      } catch {
        // The filing conversation has ended; the owner still hears about it.
        const { post, resolve } = await import("../lib/outbound.js");
        const destination = await resolve({ authenticator: "slack", principalId: process.env.B_OWNER_SLACK_ID, attributes: { role: "owner" } }, "slack", "");
        if ("error" in destination) return Response.json({ ok: true, delivered: "none" });
        await post("slack", destination.threadId, `Update on a report I filed: ${text.split("\n").slice(0, 2).join("\n")}`);
        return Response.json({ ok: true, delivered: "owner-dm" });
      }
    }),
  ],
});
