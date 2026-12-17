import { connect } from "@vercel/connect/eve";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { isScheduleAuth } from "eve/schedules";
import { offloadContent } from "eve/tools";
import type { ApprovalContext } from "eve/tools/approval";

import { isOwnRun } from "../lib/caller.js";
import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner, ownerApproval, ownerSlackId } from "../lib/owner.js";

// Vercel hosts b: its own logs, traces, and Agent Runs, plus full admin over the owner's Vercel account.
// Owner-only; the owner signs in with their Vercel account the first time b calls it.
//
// A scheduled turn (agent/schedules/optimize.md) gets the same connection, read-only, because the
// optimizer's whole evidence base is Vercel observability. A schedule session has no signed-in
// user: eve's runtime resolves a user-scoped connection's principal first and refuses it with
// `principal_required` before any token is fetched. So the scheduled path asks for an app-principal
// connection — eve then resolves `{ type: "app" }` without a user — and `createSubject` hands Vercel
// Connect the owner's user subject instead ({ type: "user", id: <their Slack id>, issuer: "slack" }),
// which is exactly the grant b already holds for their own turns. Nothing new is authorised, no
// sign-in is needed, and the token is one b has today.
const scheduleAuth = connect({
  connector: "vercel/b-vercel",
  principalType: "app",
  createSubject: () => ({ type: "user" as const, id: ownerSlackId ?? "", issuer: "slack" }),
});

// What a scheduled turn may do with that token: only what the MCP server itself marks read-only or
// non-destructive. Everything else — deploy, create, delete, env vars, domains, rollouts, anything
// with no annotation at all — is denied, even though the owner's token could do it. Denying here
// returns a refusal to the model rather than an approval prompt nobody can answer, so the optimizer
// keeps working and leaves the change for a human.
const scheduleReadOnly = {
  request: (ctx: ApprovalContext) => {
    const hints = ctx.toolAnnotations;
    if (hints?.readOnlyHint === true || hints?.destructiveHint === false) return "not-applicable" as const;
    return {
      type: "denied" as const,
      reason: "A scheduled run may only read Vercel. Put this change in a pull request or a message to your owner instead.",
    };
  },
  response: () => ({ status: "rejected" as const, reason: "A scheduled run can't approve Vercel writes." }),
};

export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  const scheduled = isScheduleAuth(caller);
  if (!isOwner(caller) && !scheduled) return null;
  // b's own runs as the owner (the audit, curiosity, the home check) use the owner's sign-in but, like
  // a schedule, only read: nobody is there to see what an unattended run would deploy or delete.
  const readOnly = scheduled || isOwnRun(caller);
  return defineMcpClientConnection({
    ...mcpServers.vercel,
    description:
      "Vercel, where you run: your own runtime logs and errors, traces and span queries, Agent Runs with per-turn model " +
      "calls and token usage, deployments and build logs, plus full admin over your owner's Vercel account: create, " +
      "configure, deploy, and delete projects, domains, env vars, and more, and the Vercel docs." +
      (readOnly ? " A scheduled run gets the read-only tools only; writes are denied." : ""),
    auth: scheduled ? scheduleAuth : mcpServers.vercel.auth,
    // Keyed to the principal; a schedule session runs as the app, so it keys on that instead of
    // shipping `undefined` and losing the connection's token cache.
    instanceKey: caller?.principalId || "schedule",
    // Full admin at the owner's request (2026-12-10): every Vercel tool, no approval prompts, for them.
    // A scheduled run only ever reads (see scheduleReadOnly above).
    approval: readOnly ? scheduleReadOnly : ownerApproval(() => true),
    toolCall: { toModelOutput: offloadContent() },
  });
});
