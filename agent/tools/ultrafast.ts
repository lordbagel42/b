import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner.js";

// Calling this switches the conversation's model (see agent.ts); it does nothing else. Owner-only,
// since Fireworks bills his Nexus account.
const ultrafast = defineTool({
  description:
    "Switch this conversation to ultrafast replies (on) or back to DeepSeek (off). Ultrafast runs on " +
    "Fireworks and answers several times faster, and is the default for this conversation; off keeps DeepSeek " +
    "for the rest of the conversation. Call it only when your owner asks for faster or ultrafast replies, " +
    "or to go back to normal. It takes effect from your next step and lasts for this conversation.",
  inputSchema: z.object({ on: z.boolean() }),
  async execute({ on }) {
    return { ok: true, ultrafast: on };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? ultrafast : null));
