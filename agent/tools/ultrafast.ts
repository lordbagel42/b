import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner.js";

// Calling this switches the conversation's model away from the default (see agent.ts); it does
// nothing else. Owner-only, since both models bill his account, and Fireworks bills his Nexus one.
const ultrafast = defineTool({
  description:
    "Switch this conversation off the default ultrafast model (on: false) or back onto it (on: true). Ultrafast " +
    "runs on Fireworks and answers several times faster, and it is what every conversation starts on; on: false " +
    "falls back to the slower normal model. Call it only when your owner asks for the normal/slower model, or to " +
    "return to ultrafast. It takes effect from your next step and lasts for this conversation.",
  inputSchema: z.object({ on: z.boolean() }),
  async execute({ on }) {
    return { ok: true, ultrafast: on };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? ultrafast : null));
