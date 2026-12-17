import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { formatMessages, nextCursor, parsePermalink, slackRead, type SlackMessage } from "../lib/slack/slack-read.js";

const slack_thread_replies = defineTool({
  description:
    "Read a Slack thread: its root message and replies, oldest first, in the same shape as slack_channel_history. " +
    "Also accepts a message permalink (https://…slack.com/archives/…) in place of channel and ts. Read-only.",
  inputSchema: z.object({
    channel: z.string().optional().describe("Channel ID the thread is in."),
    ts: z.string().optional().describe("ts of the thread's root message (or of any reply in it)."),
    permalink: z.string().optional().describe("A Slack message link; replaces channel and ts."),
    limit: z.number().int().min(1).max(200).optional().describe("Messages to return, default 100."),
    cursor: z.string().optional().describe("nextCursor from an earlier call, for the next page."),
  }),
  async execute({ permalink, limit, cursor, ...input }, ctx) {
    const target = permalink ? parsePermalink(permalink) : input;
    if (!target?.channel || !target.ts) {
      return { error: permalink ? "That isn't a Slack message link." : "Pass channel and ts, or a permalink." };
    }
    const data = await slackRead("conversations.replies", { ...target, limit: limit ?? 100, cursor }, ctx.abortSignal);
    return { messages: await formatMessages(data.messages as SlackMessage[], ctx.abortSignal), nextCursor: nextCursor(data) };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? slack_thread_replies : null));
