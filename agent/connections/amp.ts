import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner, ownerSlackId } from "../lib/owner.js";

// Amp's Puck, the owner's Amp agent dispatcher. Owner-only: it acts as them in Amp.
export default defineDynamic((ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  return defineMcpClientConnection({
    ...mcpServers.amp,
    description:
      "Amp (ampcode.com), your owner's coding agent platform, through Puck: send Puck a message to start, steer, or check on their Amp agents and threads, start a new Puck conversation, and list running orbs with their portal links.",
    instanceKey: ownerSlackId ?? "owner",
  });
});
