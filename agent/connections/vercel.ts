import { connect } from "@vercel/connect/eve";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

import { isOwner, ownerApproval } from "../lib/owner";

// Vercel hosts b, so this is where b reads its own logs, traces, and Agent Runs.
// Owner-only; the owner signs in with his Vercel account the first time b calls it.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (!isOwner(caller)) return null;
  return defineMcpClientConnection({
    url: "https://mcp.vercel.com",
    description:
      "Vercel, where you run: your own runtime logs and errors, traces and span queries, Agent Runs with per-turn model " +
      "calls and token usage, deployments and build logs, plus your owner's other Vercel projects and the Vercel docs.",
    instanceKey: caller!.principalId,
    auth: connect({
      connector: "vercel/b-vercel",
      instructions:
        "Authorize Vercel in your browser. Pick the raygen team and grant access to the b project (and any others b should read).",
    }),
    // Read-only: Vercel marks many write tools non-destructive, which ownerApproval would let run freely.
    tools: {
      allow: [
        "search_vercel_documentation",
        "list_teams",
        "list_projects",
        "get_project",
        "list_deployments",
        "get_deployment",
        "list_deployment_events",
        "get_deployment_build_logs",
        "get_runtime_logs",
        "get_runtime_errors",
        "get_project_trace",
        "get_observability_schema",
        "create_observability_query",
        "list_agent_run_projects",
        "list_agent_runs",
        "get_agent_run",
        "get_agent_run_trace",
        "get_ai_gateway_usage",
        "list_ai_gateway_models",
        "get_ai_gateway_model",
      ],
    },
    approval: ownerApproval(),
    toolCall: { toModelOutput: offloadContent() },
  });
});
