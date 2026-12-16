import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { mcpServers } from "../lib/mcp-servers.js";
import { isOwner } from "../lib/owner.js";

// Their Home Assistant, reached directly instead of through Executor's home-assistant app: one hop,
// which is what makes "turn on the lights" fast. Executor's app stays as the fallback. The token is
// HOME_ASSISTANT_TOKEN in b's credential store, approved for homeassistant.bagelindustries.com.
export default defineDynamic((ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  return defineMcpClientConnection({
    ...mcpServers["home-assistant"],
    description:
      "Home Assistant: your owner's lights, switches, sensors, media players, and timers, directly. Faster than Executor's home-assistant app; use it first.",
    instanceKey: "home-assistant",
  });
});
