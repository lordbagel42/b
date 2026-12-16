import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner, ownerApproval } from "../lib/owner.js";

// Observe holds Atom's logs, traces, errors, and metrics for every team. Owner-only.
export default defineDynamic((ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  return defineMcpClientConnection({
    ...mcpServers.observe,
    description:
      "Observe, the logs and monitoring for Atom: server logs, traces and waterfalls, error groups (and marking them fixed, " +
      "ignored, or reopened), devices' logs and spans, metrics, per-operation latency, and read-only SQL over spans, logs, metrics, and errors.",
    instanceKey: "observe-raygen",
    approval: ownerApproval(),
    toolCall: { toModelOutput: offloadContent() },
  });
});
