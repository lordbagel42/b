import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner, ownerApproval } from "../lib/owner.js";

// Atom, raygen's IoT device cloud. Owner-only: guests never see these tools.
export default defineDynamic((ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  return defineMcpClientConnection({
    ...mcpServers.atom,
    description:
      "Atom, your owner's IoT device cloud: devices, variables, functions, device commands, vitals, telemetry, events, " +
      "ledgers, fleets, firmware, OTA updates and rollouts, dashboards, connectors, webhooks, API tokens, members, and the team.",
    instanceKey: "atom-raygen",
    // call_api is marked destructive because it can reach any route; plain reads run freely.
    approval: ownerApproval(
      ({ toolName, toolInput }) =>
        toolName.endsWith("__call_api") && String(toolInput?.method ?? "").toUpperCase() === "GET",
    ),
    toolCall: { toModelOutput: offloadContent() },
  });
});
