import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { slackRead } from "../lib/slack/slack-read.js";

// Joins or leaves a public Slack channel as the bot, so b can read a channel it's pointed at without
// waiting for an invite. Anyone b talks to may ask (owner request, 2026-12-10): it only reaches public
// channels, which everyone in the workspace can already read. Private channels still need an invite.
const slack_join_channel = defineTool({
  description:
    "Join or leave a public Slack channel as yourself, by channel ID. Join one you've been pointed at so you can read it with slack_read; " +
    "leave it when you're done there, so you don't pile up memberships. Private channels still need someone to invite you.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["join", "leave"]),
    channel: z
      .string()
      .regex(/^C[A-Z0-9]+$/, "a public channel ID like C0123ABC")
      .describe("Public channel ID, like C0B8VE56X62."),
  }),
  label: { start: ({ action, channel }) => `${action === "join" ? "Joining" : "Leaving"} ${channel}` },
  async execute({ action, channel }, ctx) {
    try {
      if (action === "leave") {
        await slackRead("conversations.leave", { channel }, ctx.abortSignal);
        return { left: channel };
      }
      const data = await slackRead("conversations.join", { channel }, ctx.abortSignal);
      const c = data.channel as { name?: string; topic?: { value?: string } } | undefined;
      // Some channels (Hack Club's #meta) keep a bot allow list and remove a bot seconds after it
      // joins, while the join itself reports success. Check it stuck before saying so.
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const after = await slackRead("conversations.info", { channel }, ctx.abortSignal);
      if (!(after.channel as { is_member?: boolean } | undefined)?.is_member) {
        return {
          error: `#${c?.name ?? channel} removed you right after you joined: it only allows certain bots. You can't read it as yourself; ask a member to share what you need, or your owner to get you allow-listed.`,
        };
      }
      return {
        joined: channel,
        name: c?.name,
        topic: c?.topic?.value || undefined,
        ...(data.warning === "already_in_channel" && { alreadyMember: true }),
      };
    } catch (error) {
      const message = (error as Error).message;
      if (message.includes("method_not_supported_for_channel_type"))
        return { error: `${channel} is a private channel. Someone in it has to invite you.` };
      return { error: message };
    }
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role ? slack_join_channel : null));
