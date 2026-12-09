import { defineTool } from "eve/tools";
import { z } from "zod";

import { APPS } from "../lib/outbound";

export default defineTool({
  description:
    "Send a message to someone or somewhere through one of your channels, outside the current conversation: Slack, WhatsApp, iMessage, or SMS. " +
    "Use it when asked to DM someone, message a person, or post in a channel, such as \"dm me this\" or \"text me on iMessage\". " +
    "Pass channel \"current\" to use the app this conversation is on. On Slack, `to` is a user ID like U08R4KDL6UF for a DM, or a channel ID like C0123ABC. " +
    "On WhatsApp `to` is a phone number like +12085550123; on iMessage a phone number or Apple ID email. WhatsApp and iMessage only reach people who have messaged you there before. On SMS `to` is any phone number like +12085550123. " +
    "Pass to \"\" to message the person you're talking to, or your owner on another app. Only your owner can have you message anyone other than themselves.",
  // Both required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    channel: z.enum(["current", ...APPS]).describe("Which app to send through. \"current\" is the one this conversation is on."),
    to: z.string().describe("Recipient on that app, or \"\" for the person you're talking to (your owner when you're on a different app)."),
    text: z.string().min(1).describe("The message, in markdown."),
  }),
  async execute({ channel, to, text }, ctx) {
    const { post, resolve } = await import("../lib/outbound.js");
    const destination = await resolve(ctx.session.auth.current, channel, to);
    if ("error" in destination) return { sent: false, error: destination.error };
    const { messageId } = await post(destination.app, destination.threadId, text);
    return { sent: true, channel: destination.app, to: destination.to, messageId };
  },
});
