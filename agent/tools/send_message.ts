import { defineTool } from "eve/tools";
import { z } from "zod";

import { APPS } from "../lib/outbound";

export default defineTool({
  description:
    "Send a message to someone or somewhere through one of your channels, outside the current conversation: Slack, WhatsApp, iMessage, or SMS. " +
    "Use it when asked to DM someone, message a person, or post in a channel, such as \"dm me this\" or \"text me on iMessage\". " +
    "Never use it to answer in this conversation: your reply already goes here, so it would arrive twice. " +
    "Pass channel \"current\" to use the app this conversation is on. On Slack, `to` is a user ID like U08R4KDL6UF for a DM, or a channel ID like C0123ABC. " +
    "\"Text me\" from your owner means iMessage to their phone (RCS), which `to` \"\" on imessage reaches even when they're writing from their Mac; you never message the Mac's Apple ID chat on your own. On WhatsApp `to` is a phone number like +12085550123; on iMessage a phone number or Apple ID email. WhatsApp and iMessage only reach people who have messaged you there before. On SMS `to` is any phone number like +12085550123. " +
    "Pass to \"\" to message the person you're talking to, or your owner on another app. Outside that, only your owner decides who b may message: WhatsApp and iMessage reach your owner, or a handle your owner put on the B_OUTBOUND_ALLOWLIST env var, and only in a chat that person has already messaged you in. SMS and Slack stay owner-only. A refusal says whether it was permission or a missing chat. " +
    "On Slack, pass thread_ts (a thread's root ts, from slack_read or a message link) with a channel ID in `to` to reply inside that thread instead of posting top-level. " +
    "On WhatsApp and iMessage, pass reply_to with an earlier message's id (pho_msg_…, the id in a \"replying to …\" line) to send it as a quoted reply to that message, or \"\" for a normal send. " +
    "When what you send names a channel or a message on Slack, make it a real link: `<#C…>` for a channel and its permalink for a message. `slack_link` builds both from a channel name or ID and a ts. Never paste a bare channel ID like C0123ABC or a bare ts like 1796973139.817189 into the text.",
  // Both required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    channel: z.enum(["current", ...APPS]).describe("Which app to send through. \"current\" is the one this conversation is on."),
    to: z.string().describe("Recipient on that app, or \"\" for the person you're talking to (your owner when you're on a different app)."),
    text: z.string().min(1).describe("The message, in markdown."),
    thread_ts: z.string().describe('Slack only: the root ts of a thread to reply in, such as "1796933117.245189", or "" to post top-level.'),
    reply_to: z.string().describe('WhatsApp and iMessage only: the Photon id (pho_msg_…) of an earlier message to send this as a quoted reply to, or "" for a normal send.'),
  }),
  async execute({ channel, to, text, thread_ts, reply_to }, ctx) {
    const { currentChat, post, resolve } = await import("../lib/outbound.js");
    const destination = await resolve(ctx.session.auth.current, channel, to);
    if ("error" in destination) return { sent: false, error: destination.error };
    const quote = reply_to.trim();
    if (quote) {
      const { replyToProblem } = await import("../lib/photon-reply.js");
      const problem = replyToProblem(destination.app, quote);
      if (problem) return { sent: false, error: problem };
    }
    const thread = thread_ts.trim();
    if (thread) {
      if (destination.app !== "slack" || !/^[CGD][A-Z0-9]+$/.test(destination.to)) {
        return { sent: false, error: "thread_ts works only on Slack with a channel ID (C…, G…, or D…) in `to`. Nothing was sent." };
      }
      if (!/^\d+\.\d+$/.test(thread)) return { sent: false, error: `${thread} isn't a Slack ts like 1796933117.245189. Nothing was sent.` };
      destination.threadId = `slack:${destination.to}:${thread}`;
    }
    // b's reply already posts to this chat, so a send here arrives twice: once from the tool, once as the
    // reply. A quoted send is a different message on purpose, and says which message it is about.
    const here = await currentChat(ctx.session.auth.current, ctx.channel?.metadata);
    if (here?.app === destination.app && here.threadId === destination.threadId && !quote) {
      return { sent: false, error: "That's this conversation, and your reply already goes there. Nothing was sent: write it as your reply instead." };
    }
    const { messageId } = await post(destination.app, destination.threadId, text, [], quote);
    return { sent: true, channel: destination.app, to: destination.to, messageId, ...(quote && { quoted: quote }) };
  },
});
