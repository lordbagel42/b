import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { huddleConfig, huddleSessions, huddleState } from "../lib/huddles.js";

const huddle_status = defineTool({
  description:
    "Report whether b's Slack user account is in a huddle right now, and in which channel, from Slack's own huddle state for that account. " +
    "Also lists the huddle sessions this instance allocated, with whether any of them has audio connected (none do yet: b has no huddle audio, so Slack won't list it as a participant). " +
    "Needs a Slack user token; with none set it says huddles aren't configured instead of failing.",
  inputSchema: z.object({}),
  availableInSubagents: false,
  async execute(_input, ctx) {
    const config = huddleConfig();
    if (!config.configured) return { configured: false, inHuddle: false, sessions: [], error: config.error };
    const sessions = huddleSessions().map((s) => ({
      channel: s.channel,
      callId: s.callId,
      since: new Date(s.since).toISOString(),
      audioConnected: s.audioConnected,
    }));
    const state = await huddleState(config.config, ctx.abortSignal);
    if (!state.ok) return { configured: true, inHuddle: false, sessions, error: state.error };
    return {
      configured: true,
      account: state.account,
      inHuddle: state.inHuddle,
      channel: state.channel,
      huddleState: state.state,
      sessions,
    };
  },
});

// Owner-only, like the other Slack tools: huddle state belongs to an account the owner made for b.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? huddle_status : null));
