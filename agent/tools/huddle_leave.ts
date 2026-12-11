import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { huddleConfig, leaveHuddle, parseHuddleTarget } from "../lib/huddles.js";

const huddle_leave = defineTool({
  description:
    "End b's huddle session in a channel, which needs a Slack user token. " +
    "Slack only counts a leave from inside a connected audio session, so a huddle b never had audio in comes back as \"nothing to leave\" instead of an error. " +
    "channel takes a channel ID like C0123ABCD, a #channel mention, a message permalink, or a huddle link.",
  inputSchema: z.object({
    channel: z.string().min(1).describe("Channel whose huddle to leave: a channel ID, #channel, or a Slack link (permalink or huddle link)."),
  }),
  availableInSubagents: false,
  async execute({ channel }, ctx) {
    const config = huddleConfig();
    if (!config.configured) return { configured: false, left: false, error: config.error };
    const target = parseHuddleTarget(channel);
    if ("error" in target) return { configured: true, left: false, error: target.error };

    const out = await leaveHuddle(target.channel, config.config, ctx.abortSignal);
    if (!out.ok) return { configured: true, left: false, channel: target.channel, error: out.error };
    return { configured: true, left: out.left, channel: target.channel, ...(out.note ? { note: out.note } : {}) };
  },
});

// Owner-only, like the other Slack tools: a huddle acts as an account the owner made for b.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? huddle_leave : null));
