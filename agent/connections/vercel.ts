import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

import { mcpServers } from "../lib/mcp-servers";
import { isOwner, ownerApproval } from "../lib/owner";

// Vercel hosts b: its own logs, traces, and Agent Runs, plus full admin over the owner's Vercel account.
// Owner-only; the owner signs in with his Vercel account the first time b calls it.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (!isOwner(caller)) return null;
  return defineMcpClientConnection({
    ...mcpServers.vercel,
    description:
      "Vercel, where you run: your own runtime logs and errors, traces and span queries, Agent Runs with per-turn model " +
      "calls and token usage, deployments and build logs, plus full admin over your owner's Vercel account: create, " +
      "configure, deploy, and delete projects, domains, env vars, and more, and the Vercel docs.",
    instanceKey: caller!.principalId,
    // Full admin at the owner's request (2026-12-10): every Vercel tool, no approval prompts.
    approval: ownerApproval(() => true),
    toolCall: { toModelOutput: offloadContent() },
  });
});
