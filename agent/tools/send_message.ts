import { defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner as isOwnerPrincipal } from "../lib/owner";

type Channel = "slack" | "whatsapp" | "imessage";
const CHANNELS: Channel[] = ["slack", "whatsapp", "imessage"];

const OWNER_HANDLE: Record<Channel, string | undefined> = {
  slack: process.env.B_OWNER_SLACK_ID,
  whatsapp: process.env.B_OWNER_WHATSAPP,
  imessage: process.env.B_OWNER_IMESSAGE,
};

export default defineTool({
  description:
    "Send a message to someone or somewhere through one of your channels, outside the current conversation: Slack, WhatsApp, or iMessage. " +
    "Use it when asked to DM someone, message a person, or post in a channel, such as \"dm me this\" or \"text me on iMessage\". " +
    "Pass channel \"current\" to use the app this conversation is on. On Slack, `to` is a user ID like U08R4KDL6UF for a DM, or a channel ID like C0123ABC. " +
    "On WhatsApp `to` is a phone number like +12085550123; on iMessage a phone number or Apple ID email. WhatsApp and iMessage only reach people who have messaged you there before. " +
    "Pass to \"\" to message the person you're talking to, or your owner on another app. Only your owner can have you message anyone other than themselves.",
  // Both required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    channel: z.enum(["current", ...CHANNELS]).describe("Which app to send through. \"current\" is the one this conversation is on."),
    to: z.string().describe("Recipient on that app, or \"\" for the person you're talking to (your owner when you're on a different app)."),
    text: z.string().min(1).describe("The message, in markdown."),
  }),
  async execute({ channel: requested, to, text }, ctx) {
    const caller = ctx.session.auth.current;
    const callerApp = CHANNELS.find((c) => c === caller?.authenticator);
    const channel: Channel | undefined = requested === "current" ? callerApp : requested;
    if (!channel) return { sent: false, error: "This conversation isn't on Slack, WhatsApp, or iMessage; name the channel." };

    const owner = isOwnerPrincipal(caller) || caller?.attributes.role === "owner";
    const self = channel === callerApp ? caller?.principalId : owner ? OWNER_HANDLE[channel] : undefined;
    const target = to.trim() || self;
    if (!target) return { sent: false, error: `No recipient on ${channel}: pass \`to\`.` };
    if (!owner && target !== caller?.principalId) {
      return { sent: false, error: "Only your owner can have you message other people. You can message the person you're talking to." };
    }

    if (channel === "slack") {
      const { slackBot } = await import("../lib/slack-bot.js");
      const bot = await slackBot();
      const isUser = /^[UW][A-Z0-9]+$/.test(target);
      const destination = isUser ? await bot.openDM(target) : bot.channel(`slack:${target}`);
      const sent = await destination.post({ markdown: text });
      return { sent: true, channel, to: target, kind: isUser ? "dm" : "channel", messageId: sent.id };
    }

    const { chatFor } = await import("../lib/photon-chats.js");
    const threadId = await chatFor(channel, target);
    if (!threadId) {
      return { sent: false, error: `I have no ${channel} chat with ${target} yet. They need to message me on ${channel} once first. Nothing was sent.` };
    }
    const { bot } = await import("../channels/whatsapp.js");
    await bot.initialize();
    const sent = await bot.thread(threadId).post({ markdown: text });
    return { sent: true, channel, to: target, messageId: sent.id };
  },
});
