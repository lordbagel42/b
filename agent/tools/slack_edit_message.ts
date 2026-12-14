import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner";

// Edits or deletes one of b's own Slack messages. Slack only lets a bot change what it posted, so
// that guard is Slack's own; owner-only because a guest shouldn't rewrite what b already said.
const slack_edit_message = defineTool({
  description:
    "Edit or delete a Slack message you posted yourself, by channel ID and message ts (from slack_read, slack_thread_replies, " +
    "or the result of send_message). Edit replaces the whole text, written in Markdown, so links like [PR #12](https://...) work. " +
    "Use it to fix a message in place instead of posting a corrected copy. Slack refuses messages someone else posted.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["edit", "delete"]),
    channel: z.string().regex(/^[CDG][A-Z0-9]+$/, "a channel ID like C0123ABC").describe("Channel or DM ID."),
    ts: z.string().regex(/^\d+\.\d+$/, "a message ts like 1796971376.990829"),
    text: z.string().describe('The new text for edit, in Markdown. "" for delete.'),
  }),
  label: { start: ({ action, channel }) => `${action === "edit" ? "Editing" : "Deleting"} a message in ${channel}` },
  async execute({ action, channel, ts, text }, ctx) {
    if (action === "edit" && !text.trim()) return { error: "Give the new text, or use delete." };
    const { connectSlackAdapter } = await import("@vercel/connect/chat");
    const { botToken } = connectSlackAdapter("slack/b");
    const token = typeof botToken === "function" ? await botToken() : botToken;
    const method = action === "edit" ? "chat.update" : "chat.delete";
    // The same conversion every other Slack post gets, so an edit's links work too.
    const { slackLinks } = await import("../lib/slack-markdown.js");
    const body = action === "edit" ? { channel, ts, markdown_text: slackLinks(text) } : { channel, ts };
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: ctx.abortSignal,
    });
    const data = (await response.json()) as { ok: boolean; error?: string };
    if (data.ok) {
      // Keep the record of b's own posts in step with Slack, so the next turn in that conversation
      // reads what the message says now, or doesn't read one that is gone (lib/slack-outbound.ts).
      const { forgetPost, revisePost } = await import("../lib/slack-outbound.js");
      const threadId = `slack:${channel}:`;
      await (action === "edit" ? revisePost(threadId, ts, text) : forgetPost(threadId, ts));
      return action === "edit" ? { edited: ts } : { deleted: ts };
    }
    if (data.error === "cant_update_message" || data.error === "cant_delete_message") {
      return { error: "That message isn't yours: you can only change messages you posted." };
    }
    return { error: `Slack ${method} failed: ${data.error ?? `HTTP ${response.status}`}` };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? slack_edit_message : null));
