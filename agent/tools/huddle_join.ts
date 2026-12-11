import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { allocateHuddle, huddleConfig, huddleState, parseHuddleTarget } from "../lib/huddles.js";

const huddle_join = defineTool({
  description:
    "Open a Slack huddle with b's own user account in a channel, which needs a Slack user token. " +
    "This allocates the huddle's meeting the way a Slack client does before its audio connects; b has no audio yet, " +
    "and Slack only counts an account as in a huddle once its media connects. So this does not make b a participant: " +
    "report what the result says (sessionAllocated, inHuddle, audioConnected), never that b is in the huddle or can hear anyone. " +
    "channel takes a channel ID like C0123ABCD, a #channel mention, a message permalink, or a huddle link.",
  inputSchema: z.object({
    channel: z.string().min(1).describe("Channel to huddle in: a channel ID, #channel, or a Slack link (permalink or huddle link)."),
  }),
  availableInSubagents: false,
  async execute({ channel }, ctx) {
    const config = huddleConfig();
    if (!config.configured) return { configured: false, sessionAllocated: false, error: config.error };
    const target = parseHuddleTarget(channel);
    if ("error" in target) return { configured: true, sessionAllocated: false, error: target.error };

    const out = await allocateHuddle(target.channel, config.config, ctx.abortSignal);
    if (!out.ok) return { configured: true, sessionAllocated: false, channel: target.channel, error: out.error };

    // Ask Slack what it thinks right after: that is the honest answer to "is b in the huddle".
    const state = await huddleState(config.config, ctx.abortSignal).catch(() => null);
    const inHuddle = state?.ok ? state.inHuddle : false;
    return {
      configured: true,
      sessionAllocated: true,
      channel: target.channel,
      account: out.account,
      callId: out.session.callId,
      threadTs: out.session.threadTs,
      huddleLink: out.huddleLink,
      participantsAtJoin: out.session.participants,
      inHuddle,
      audioConnected: false,
      note: inHuddle
        ? "Slack lists the account in this huddle."
        : "b is not in this huddle: the meeting is allocated but no audio is connected, so nobody can hear b and Slack doesn't list it as a participant. Don't say b joined the huddle.",
    };
  },
});

// Owner-only, like the other Slack tools: a huddle acts as an account the owner made for b.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? huddle_join : null));
