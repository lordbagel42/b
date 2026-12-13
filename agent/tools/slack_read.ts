import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

// Reads a Slack channel's recent messages or one thread's replies, on the same bot token as the Slack
// channel. The bot sees only conversations it's a member of.

type SlackMessage = {
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  reactions?: { name: string; count: number }[];
  files?: { name?: string }[];
  blocks?: unknown[];
  streaming_state?: string;
};

// Block-only messages carry their words in the blocks' text fields.
function blockText(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(blockText);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => (key === "text" && typeof v === "string" ? [v] : blockText(v)));
}

const slack_read = defineTool({
  description:
    "Read a Slack channel's recent messages, or every reply in one thread, for context. " +
    "Use it when someone says to read the channel or thread instead of asking them to paste it. " +
    "Returns oldest first, with author names, ts, text, reactions, and which messages start threads (read those with thread_ts).",
  inputSchema: z.object({
    channel: z.string().min(1).describe("Channel ID (C…, G…, or D…)."),
    thread_ts: z.string().describe('A thread parent\'s ts to read its replies, or "" for the channel itself.'),
    limit: z.number().int().describe("Messages to return, 1 to 200. Pass 0 for 50."),
    oldest: z.string().describe('Only messages after this ts, or "" for no bound.'),
  }),
  async execute({ channel, thread_ts, limit, oldest }, ctx) {
    const { connectSlackAdapter } = await import("@vercel/connect/chat");
    const { botToken } = connectSlackAdapter("slack/b");
    const token = typeof botToken === "function" ? await botToken() : botToken;
    const slack = async (method: string, params: Record<string, string>) => {
      const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: ctx.abortSignal,
      });
      const data = await res.json();
      if (!data.ok) throw new Error(`Slack ${method} failed: ${data.error}${data.needed ? ` (missing scope: ${data.needed})` : ""}`);
      return data;
    };

    // Guests may read public channels only: the bot also sits in private channels and DMs they can't see.
    if (ctx.session.auth.current?.attributes.role !== "owner") {
      const info = await slack("conversations.info", { channel: channel.trim() }).catch(() => null);
      const c = info?.channel;
      if (!c || c.is_private || c.is_im || c.is_mpim) return { error: "For guests, only public channels can be read. This one is private or a DM." };
    }

    const params: Record<string, string> = { channel: channel.trim(), limit: String(Math.min(Math.max(limit || 50, 1), 200)) };
    if (oldest.trim()) params.oldest = oldest.trim();
    if (thread_ts.trim()) params.ts = thread_ts.trim();
    const data = await slack(thread_ts.trim() ? "conversations.replies" : "conversations.history", params);
    const messages = (data.messages as SlackMessage[]).sort((a, b) => Number(a.ts) - Number(b.ts));

    const names = new Map<string, string>();
    await Promise.all(
      [...new Set(messages.map((m) => m.user).filter((u): u is string => !!u))].map(async (id) => {
        const info = await slack("users.info", { user: id }).catch(() => null);
        const p = info?.user?.profile;
        names.set(id, p?.display_name || p?.real_name || info?.user?.name || id);
      }),
    );

    return {
      messages: messages.map((m) => ({
        ts: m.ts,
        author: m.user ? `${names.get(m.user)} (${m.user})` : (m.username ?? m.bot_id ?? "unknown"),
        text: m.text || blockText(m.blocks).join(" ") || (m.streaming_state === "in_progress" ? "(still streaming, no text yet)" : ""),
        ...(m.thread_ts === m.ts && m.reply_count ? { startsThread: true, replies: m.reply_count } : {}),
        ...(m.reactions?.length ? { reactions: m.reactions.map((r) => `:${r.name}: ${r.count}`) } : {}),
        ...(m.files?.length ? { files: m.files.map((f) => f.name ?? "file") } : {}),
      })),
      more: !!data.has_more,
    };
  },
});

// The owner reads anything the bot is in; guests read public channels only (checked in execute), since
// the bot can see private channels and DMs the person asking can't (owner request, 2026-12-10).
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role ? slack_read : null));
