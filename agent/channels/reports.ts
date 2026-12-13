import { defineChannel, POST } from "eve/channels";
import { z } from "zod";

import { bearerMatches, isOwner } from "../lib/owner";
import { conversationUpdate, ownerUpdate } from "../lib/report-update.js";
import { backfillReportTitles } from "../lib/report-title-backfill.js";
import { setStatus, STATUSES } from "../lib/reports.js";

// Where the engineer fixing b's reports marks them fixed, shipped, and so on. Each change goes back
// to the conversation that filed the report, or to the owner's Slack DM once that has ended.
// Authenticated with B_REPORTS_TOKEN as a bearer token.
const update = z.object({ status: z.enum(STATUSES), note: z.string().max(2000).optional() });

// The one-off title repair (lib/report-title-backfill.ts), reachable at POST /eve/v1/reports/backfill-titles.
//
// It is matched inside the :id route rather than as a route of its own, because eve's compiler treats
// /eve/v1/reports/backfill-titles and /eve/v1/reports/:id as the same route: a second POST in this
// channel fails the build ("compile/channel-route-duplicate"), and moving it to another channel file
// is worse, since the loser is dropped and only one of the two survives. So the literal is handled
// first here, and no report id can collide with it: ids are `r_` and hex (lib/reports.ts).
const BACKFILL = "backfill-titles";

export default defineChannel({
  routes: [
    POST("/eve/v1/reports/:id", async (request, { params, attachSession }) => {
      if (!bearerMatches(request, process.env.B_REPORTS_TOKEN)) return new Response("unauthorized", { status: 401 });
      if (params.id === BACKFILL) {
        // Idempotent: a second run finds no title left ending in an ellipsis to rewrite.
        const { changed, scanned } = await backfillReportTitles();
        return Response.json({ ok: true, changed: changed.length, ids: changed, scanned });
      }
      const parsed = update.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        const error =
          parsed.error.issues[0]?.path[0] === "note"
            ? "note must be a string of at most 2000 characters"
            : `status must be one of ${STATUSES.join(", ")}`;
        return Response.json({ error }, { status: 400 });
      }
      const report = await setStatus(params.id!, parsed.data.status, parsed.data.note ?? null);
      if (!report) return Response.json({ error: "no such report" }, { status: 404 });

      const notifyOwner = async () => {
        const { shouldNotify } = await import("../lib/notifications.js");
        return shouldNotify({
          source: "report",
          id: report.id,
          eventId: `${report.id}:${report.updatedAt.toISOString()}`,
          title: report.title,
          status: report.status,
          failed: ["needs-info", "wontfix"].includes(report.status),
        });
      };
      const ownerConversation = report.sessionId && isOwner(report.auth as { principalId?: string; authenticator?: string });
      if (ownerConversation && !(await notifyOwner())) return Response.json({ ok: true, delivered: "suppressed" });

      // Two renderings of the same change: the conversation that filed it hears what to do next, the
      // owner hears a short status they can read in one look. See lib/report-update.ts.
      try {
        // A report filed from a Slack reaction has no conversation to answer in; the owner hears instead.
        if (!report.sessionId) throw new Error("no filing conversation");
        await attachSession(report.sessionId).send(conversationUpdate(report), { auth: report.auth as never });
        return Response.json({ ok: true, delivered: "conversation" });
      } catch {
        // The filing conversation has ended; the owner still hears about it.
        if (!ownerConversation && !(await notifyOwner())) return Response.json({ ok: true, delivered: "suppressed" });
        const { post, resolve } = await import("../lib/outbound.js");
        const destination = await resolve(
          { authenticator: "slack", principalId: process.env.B_OWNER_SLACK_ID, attributes: { role: "owner" } },
          "slack",
          "",
        );
        if ("error" in destination) return Response.json({ ok: true, delivered: "none" });
        await post("slack", destination.threadId, ownerUpdate(report), [], "", "a report update");
        return Response.json({ ok: true, delivered: "owner-dm" });
      }
    }),
  ],
});
