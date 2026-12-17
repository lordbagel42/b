import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { nextCursor, slackRead, userNames } from "../lib/slack/slack-read.js";

type Conversation = {
  id: string;
  name?: string;
  is_private?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  user?: string;
  topic?: { value?: string };
};

const slack_channels = defineTool({
  description:
    "List the Slack channels, private channels, and DMs you're a member of, with their IDs for slack_channel_history. Read-only.",
  inputSchema: z.object({
    cursor: z.string().optional().describe("nextCursor from an earlier call, for the next page."),
  }),
  async execute({ cursor }, ctx) {
    const data = await slackRead(
      "users.conversations",
      { types: "public_channel,private_channel,mpim,im", exclude_archived: true, limit: 200, cursor },
      ctx.abortSignal,
    );
    const channels = data.channels as Conversation[];
    const names = await userNames(
      channels.flatMap((c) => (c.is_im && c.user ? [c.user] : [])),
      ctx.abortSignal,
    );
    return {
      channels: channels.map((c) => ({
        id: c.id,
        name: c.is_im ? `DM with ${(c.user && names.get(c.user)) ?? c.user}` : c.name,
        type: c.is_im ? "dm" : c.is_mpim ? "group dm" : c.is_private ? "private" : "public",
        topic: c.topic?.value || undefined,
      })),
      nextCursor: nextCursor(data),
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? slack_channels : null));
