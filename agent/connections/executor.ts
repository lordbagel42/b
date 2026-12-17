import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner, ownerSlackId } from "../lib/owner.js";

// Executor holds the owner's accounts and secrets, so only the owner gets it.
// The owner signs in with their own Executor account the first time b calls it.
export default defineDynamic((ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  return defineMcpClientConnection({
    ...mcpServers.executor,
    description:
      "Executor (executor.sh): your owner's hub of connected apps, accounts, and MCP servers. Search and call app tools, run JavaScript across apps, and build and deploy new Executor apps.",
    // Keyed to the owner, not the channel, and signed in as the owner's one subject (mcp-servers.ts),
    // so a sign-in on any app covers all of them.
    instanceKey: ownerSlackId ?? "owner",
  });
});
