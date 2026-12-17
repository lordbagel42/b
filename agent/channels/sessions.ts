import { POST, defineChannel } from "eve/channels";
import { sessions } from "eve/server";
import { SessionNotActiveError } from "eve/sessions";

import { bearerMatches, delegateAuth } from "../lib/owner.js";

// POST /eve/v1/sessions/end with `Authorization: Bearer <B_MCP_TOKEN>` and
// `{"sessionIds": [...], "reason"?: "..."}` ends those sessions, whoever they belong to. eve's own
// /eve/v1/session/:id/end only lets a session's members end it, so the owner can't retire a
// WhatsApp, schedule, worker, or guest session that way. Each channel starts a fresh session on its
// next message. Answers with each ID's outcome.
export default defineChannel({
  routes: [
    POST("/eve/v1/sessions/end", async (request) => {
      if (!bearerMatches(request, process.env.B_MCP_TOKEN)) return new Response("not found", { status: 404 });
      const body = (await request.json().catch(() => null)) as { sessionIds?: unknown; reason?: unknown } | null;
      const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter((id): id is string => typeof id === "string") : [];
      if (ids.length === 0) return Response.json({ ok: false, error: "sessionIds must be a non-empty array of strings" }, { status: 400 });
      const reason = typeof body?.reason === "string" ? body.reason : "owner ended the session";

      const results: Record<string, string> = {};
      for (const id of ids) {
        try {
          await sessions.end(id, { auth: delegateAuth("mcp"), reason });
          results[id] = "ended";
        } catch (error) {
          results[id] = SessionNotActiveError.is(error) ? "not_active" : `error: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      return Response.json({ ok: true, results });
    }),
  ],
});
