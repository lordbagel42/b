import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description:
    "Send a message to someone or somewhere through one of your channels, outside the current conversation. " +
    "Use it when asked to DM someone, message a person, or post in a channel, such as \"dm me this\". " +
    "On Slack, `to` is a user ID like U08R4KDL6UF for a DM, or a channel ID like C0123ABC to post in that channel. " +
    "Omit `to` to DM the person you're talking to. Only your owner can have you message anyone other than themselves.",
  inputSchema: z.object({
    channel: z.enum(["slack"]).default("slack").describe("Which of your channels to send through."),
    to: z.string().optional().describe("Slack user ID (U…/W…) to DM, or channel ID (C…/G…) to post in. Defaults to the caller."),
    text: z.string().min(1).describe("The message, in Slack markdown."),
  }),
  async execute({ to, text }, ctx) {
    const caller = ctx.session.auth.current;
    const callerId = caller?.authenticator === "slack" ? caller.principalId : undefined;
    const isOwner = caller?.attributes.role === "owner" || callerId === process.env.B_OWNER_SLACK_ID;
    const target = to?.trim() || callerId || process.env.B_OWNER_SLACK_ID;
    if (!target) throw new Error("No recipient: pass a Slack user or channel ID in `to`.");
    if (!isOwner && target !== callerId) {
      throw new Error("Only your owner can have you message other people or channels. You can DM the person you're talking to.");
    }

    const { slackBot } = await import("../lib/slack-bot.js");
    const bot = await slackBot();
    const isUser = /^[UW][A-Z0-9]+$/.test(target);
    const destination = isUser ? await bot.openDM(target) : bot.channel(`slack:${target}`);
    const sent = await destination.post({ markdown: text });
    return { sent: true, to: target, kind: isUser ? "dm" : "channel", messageId: sent.id };
  },
});
