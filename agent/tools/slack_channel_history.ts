import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { formatMessages, nextCursor, slackRead, type SlackMessage } from "../lib/slack/slack-read.js";

const slack_channel_history = defineTool({
  description:
    "Read recent messages in a Slack channel, private channel, or DM you're in, newest first. Each message has ts, " +
    "the author's user ID and display name, text, threadTs and replyCount when it has a thread (read those with " +
    "slack_thread_replies), and reactions. Pass nextCursor back as cursor for older messages. Read-only.",
  inputSchema: z.object({
    channel: z.string().min(1).describe("Channel ID (C…, G…, or D…). Find IDs with slack_channels."),
    limit: z.number().int().min(1).max(200).optional().describe("Messages to return, default 50."),
    oldest: z.string().optional().describe("Only messages after this ts (Unix seconds, like 1733800000.000100)."),
    latest: z.string().optional().describe("Only messages before this ts."),
    cursor: z.string().optional().describe("nextCursor from an earlier call, for the next page."),
  }),
  async execute({ channel, limit, oldest, latest, cursor }, ctx) {
    const data = await slackRead("conversations.history", { channel, limit: limit ?? 50, oldest, latest, cursor }, ctx.abortSignal);
    return { messages: await formatMessages(data.messages as SlackMessage[], ctx.abortSignal), nextCursor: nextCursor(data) };
  },
});

// Owner powers: reading channels can expose anything b can see, so guests don't get it.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? slack_channel_history : null));
