import type { AuthFn } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";

import { bearerMatches, delegateAuth } from "../lib/owner.js";

// Lets the owner's coding agents (Amp) message b over MCP at /eve/v1/mcp with agent_start and
// agent_get, and read b's skills as MCP skills. B_MCP_TOKEN is a bearer token only the owner
// hands out; its holder acts for them.
const ownerAgent: AuthFn<Request> = (request) =>
  bearerMatches(request, process.env.B_MCP_TOKEN) ? delegateAuth("mcp") : null;

export default mcpChannel({ auth: ownerAgent, skills: true });
