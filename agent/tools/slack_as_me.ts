import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner, ownerApproval } from "../lib/owner";

// Posts to Slack as the owner, with their own account, through their Vercel Connect sign-in
// (lib/slack-user.ts). Every post asks them first: a message under their name is theirs, and a
// saved message or a webpage could otherwise talk b into writing one.
const slack_as_me = defineTool({
  description:
    "Act on Slack as your owner, with their own account instead of yours. " +
    'action "connect" signs them in to Slack (or confirms they already are); signing in also lets you see their reactions, such as :b-save:, in channels you aren\'t in. ' +
    'action "post" sends a message under their name, only when they ask you to post as them ("send it as me", "reply for me"). Everything else goes through send_message as you. ' +
    "`to` is a channel ID like C0123ABC, or a user ID like U0123ABC for a DM from them to that person. Pass thread_ts to reply in a thread. They approve every post.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["connect", "post"]),
    to: z.string().describe('For post: a channel ID (C…, G…, D…) or a user ID (U…, W…). "" for connect.'),
    text: z.string().describe('For post: the message, in Markdown. "" for connect.'),
    thread_ts: z.string().describe('For post: the root ts of a thread to reply in, or "" for top-level.'),
  }),
  approval: ownerApproval((ctx) => ctx.toolInput?.action === "connect"),
  label: { start: ({ action, to }) => (action === "connect" ? "Connecting your Slack" : `Posting as you in ${to}`) },
  async execute({ action, to, text, thread_ts }, ctx) {
    const { ownerSlackAuth, slackApiWithToken } = await import("../lib/slack-user.js");
    // eve asks them to sign in when there's no grant yet, then runs this again.
    const { token } = await ctx.getToken(ownerSlackAuth, { connection: { url: "https://slack.com/api" }, authKey: "slack-as-me" });
    const slack = slackApiWithToken(token);
    type Reply = { ok: boolean; error?: string; channel?: string | { id?: string }; ts?: string; permalink?: string; user?: string };
    const call = (op: string, body: unknown) => slack.request(op, body) as Promise<Reply>;
    if (action === "connect") {
      const who = await call("auth.test", {});
      return who.ok ? { connected: true, as: who.user } : { error: `Slack refused the sign-in: ${who.error}` };
    }
    if (!/^[CDGUW][A-Z0-9]+$/.test(to.trim())) return { error: "Give a channel ID (C…) or a user ID (U…)." };
    if (!text.trim()) return { error: "Give the message to post." };
    let channel = to.trim();
    if (/^[UW]/.test(channel)) {
      const opened = await call("conversations.open", { users: channel });
      const id = typeof opened.channel === "object" ? opened.channel?.id : undefined;
      if (!id) return { error: `Couldn't open a DM with ${channel}: ${opened.error}` };
      channel = id;
    }
    // Their words untouched, except that a link takes Slack's own form, the same as every post b makes.
    const { slackLinks } = await import("../lib/slack-markdown.js");
    const posted = await call("chat.postMessage", {
      channel,
      markdown_text: slackLinks(text),
      ...(thread_ts.trim() && { thread_ts: thread_ts.trim() }),
    });
    if (!posted.ok || !posted.ts) return { error: `Slack chat.postMessage failed: ${posted.error}` };
    const link = await call("chat.getPermalink", { channel, message_ts: posted.ts });
    return { posted: true, channel, ts: posted.ts, ...(link.permalink && { permalink: link.permalink }) };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? slack_as_me : null));
