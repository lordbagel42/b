import type { Chat } from "chat";

// b's Slack conversations run on eve's Slack channel. This Chat SDK instance only posts on its
// own: DMs and channel posts from send_message, json-render cards, file uploads, and the
// Satellite pairing card. It serves no webhooks.
let bot: Chat | undefined;

export async function slackBot(): Promise<Chat> {
  if (!bot) {
    const [{ Chat }, { createSlackAdapter }, { createPostgresState }, { connectSlackAdapter }] = await Promise.all([
      import("chat"),
      import("@chat-adapter/slack"),
      import("@chat-adapter/state-pg"),
      import("@vercel/connect/chat"),
    ]);
    bot = new Chat({
      userName: "b",
      adapters: {
        slack: createSlackAdapter({ ...connectSlackAdapter("slack/b"), botUserId: process.env.B_SLACK_BOT_USER_ID }),
      },
      state: createPostgresState(),
    });
  }
  await bot.initialize();
  return bot;
}

/**
 * The Chat SDK thread ID of the Slack thread b is answering in, from eve's Slack channel metadata.
 * A DM is one session (see patches/eve.patch) with no fixed thread, so there it's the thread of the
 * message b is answering: "" (top level) for a plain DM message.
 */
export async function slackThreadId(metadata: unknown): Promise<string | null> {
  const { channelId, threadTs, codeChannel, triggeringMessageTs } = (metadata ?? {}) as {
    channelId?: string | null;
    threadTs?: string | null;
    codeChannel?: boolean;
    triggeringMessageTs?: string | null;
  };
  // Slack channel IDs never hold a colon; other channels' metadata, such as WhatsApp's "photon:…", do.
  if (!channelId || channelId.includes(":")) return null;
  if (!codeChannel || !triggeringMessageTs) return `slack:${channelId}:${threadTs ?? ""}`;
  try {
    const { getToken } = await import("@vercel/connect");
    const token = await getToken("slack/b", { subject: { type: "app" } });
    const url = `https://slack.com/api/conversations.replies?${new URLSearchParams({ channel: channelId, ts: triggeringMessageTs, limit: "1" })}`;
    const data = (await (await fetch(url, { headers: { authorization: `Bearer ${token}` } })).json()) as {
      messages?: { ts?: string; thread_ts?: string }[];
    };
    const message = data.messages?.find((m) => m.ts === triggeringMessageTs) ?? data.messages?.[0];
    return `slack:${channelId}:${message?.thread_ts ?? ""}`;
  } catch (error) {
    // A card in the thread b was answering beats no card at all, which is what a lost root lookup
    // used to mean: the job still ran, and nothing in Slack said it existed (2026-12-13).
    console.error("slack thread root lookup failed", channelId, triggeringMessageTs, error);
    return `slack:${channelId}:${threadTs ?? ""}`;
  }
}

/**
 * Where a Slack message's activity goes, and which card it belongs to: the thread, plus the exact
 * message b answered, so the jobs started for one turn share one card instead of one each.
 */
export async function slackCardTarget(metadata: unknown): Promise<{ thread: string; group: string } | null> {
  const thread = await slackThreadId(metadata);
  if (!thread) return null;
  const { triggeringMessageTs } = (metadata ?? {}) as { triggeringMessageTs?: string | null };
  return { thread, group: `${thread}|${triggeringMessageTs ?? ""}` };
}
