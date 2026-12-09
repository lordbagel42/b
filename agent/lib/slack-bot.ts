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

/** The Chat SDK thread ID of the Slack thread a session runs in, from eve's Slack channel metadata. */
export function slackThreadId(metadata: unknown): string | null {
  const { channelId, threadTs } = (metadata ?? {}) as { channelId?: string | null; threadTs?: string | null };
  return channelId ? `slack:${channelId}:${threadTs ?? ""}` : null;
}
