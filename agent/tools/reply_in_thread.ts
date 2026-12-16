import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description:
    "In a Slack DM, post your reply in a thread instead of as a plain message. Use it only when someone asks you to reply in a thread, " +
    "or for a long side discussion worth branching off. By default the thread hangs off the message you're answering. " +
    "Put your whole reply in `text` and end your turn without writing anything else, or it also lands in the DM. " +
    "Once someone writes to you in that thread, your replies stay there on their own.",
  inputSchema: z.object({
    text: z.string().min(1).describe("Your reply, in Slack markdown."),
    messageTs: z.string().optional().describe("ts of the message to thread under. Defaults to the message you're answering."),
  }),
  availableInSubagents: false,
  async execute({ text, messageTs }, ctx) {
    const { channelId, codeChannel, triggeringMessageTs } = (ctx.channel?.metadata ?? {}) as {
      channelId?: string | null;
      codeChannel?: boolean;
      triggeringMessageTs?: string | null;
    };
    if (!channelId || !codeChannel) {
      return { posted: false, error: "Only works in a Slack DM. In channels you already reply in the thread." };
    }
    const root = messageTs ?? triggeringMessageTs;
    if (!root) return { posted: false, error: "No message to thread under; pass messageTs." };
    const { slackBot, slackThreadId } = await import("../lib/slack/slack-bot.js");
    // A message already in a thread keeps that thread; a plain DM message becomes the thread's root.
    const current = await slackThreadId({ channelId, codeChannel, triggeringMessageTs: root });
    const threadId = current && !current.endsWith(":") ? current : `slack:${channelId}:${root}`;
    // Slack's own link form on the wire; the record below keeps b's markdown, as the turn's own
    // streamed reply does (lib/slack/slack-markdown.ts).
    const { slackLinks } = await import("../lib/slack/slack-markdown.js");
    const sent = await (await slackBot()).thread(threadId).post({ markdown: slackLinks(text) });
    // It is the turn's reply, but posted here rather than streamed by eve, so nothing else records
    // it: without this the thread's next turn answers blind (lib/slack/slack-outbound.ts).
    const { rememberPost } = await import("../lib/slack/slack-outbound.js");
    await rememberPost({ threadId, ts: sent.id, text, source: "a reply you put in the thread" });
    return { posted: true, threadTs: threadId.split(":")[2], messageId: sent.id };
  },
});
