import { createSlackAdapter } from "@chat-adapter/slack";
import { createPostgresState } from "@chat-adapter/state-pg";
import { connectSlackAdapter } from "@vercel/connect/chat";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

import { ownerSlackId as ownerId, slackAuth } from "../lib/owner";

type SlackActionPayload = {
  channel?: { id?: string };
  container?: { channel_id?: string; thread_ts?: string };
  message?: { thread_ts?: string };
};

function slackAdapter() {
  const adapter = createSlackAdapter({
    ...connectSlackAdapter("slack/b"),
    // Set explicitly so b always recognizes its own messages, even if looking itself up fails.
    botUserId: process.env.B_SLACK_BOT_USER_ID,
  });
  // Slack rejects typing statuses over 50 characters, and tool labels often run longer, which hid the indicator.
  const startTyping = adapter.startTyping.bind(adapter);
  adapter.startTyping = (threadId, status, options) =>
    startTyping(threadId, status && status.length > 50 ? `${status.slice(0, 49)}…` : status, options);
  // DM messages outside a thread map to the conversation (`slack:D…:`), but clicks on them map to
  // `slack:D…:<message ts>`, so approval buttons in DMs never reached the session. Route them the same way.
  const blockActions = adapter as unknown as {
    handleBlockActions(payload: SlackActionPayload, options: unknown): unknown;
    encodeThreadId(parts: { channel: string; threadTs: string }): string;
  };
  const handleBlockActions = blockActions.handleBlockActions;
  blockActions.handleBlockActions = function (payload, options) {
    const channel = payload.channel?.id ?? payload.container?.channel_id ?? "";
    const inThread = payload.message?.thread_ts || payload.container?.thread_ts;
    if (!channel.startsWith("D") || inThread) return handleBlockActions.call(this, payload, options);
    const encode = this.encodeThreadId;
    this.encodeThreadId = (parts) => encode.call(this, { ...parts, threadTs: "" });
    try {
      return handleBlockActions.call(this, payload, options);
    } finally {
      this.encodeThreadId = encode;
    }
  };
  return adapter;
}

export const { bot, channel, send, respond } = chatSdkChannel({
  userName: "b",
  // Served at /eve/v1/slack, where Vercel Connect forwards Slack events.
  adapters: { slack: slackAdapter() },
  // Reads POSTGRES_URL from the Neon integration.
  state: createPostgresState(),
  resolveInputAuth: (event) => slackAuth(event.user?.userId),
});

const RESET = /^\s*\/?reset\s*$/i;

async function handle(thread: Thread<{ sessionId?: string }>, message: Message) {
  // Never answer bots, including b itself, so two bots can't talk to each other forever.
  if (message.author.isMe || message.author.isBot === true) return;
  if (RESET.test(message.text) && message.author.userId === ownerId) return reset(thread);
  const delivery = await send(messageContentOf(message), {
    thread,
    auth: slackAuth(message.author.userId),
    idempotencyKey: message.id,
  });
  await thread.setState({ sessionId: delivery.sessionId });
}

// Ends this thread's eve session, so the next message starts with no history.
async function reset(thread: Thread<{ sessionId?: string }>) {
  let sessionId = (await thread.state)?.sessionId;
  if (!sessionId) {
    // respond() never creates a session, so this only finds one that already owns the thread.
    sessionId = await respond([{ interactionId: "b-reset-probe", optionId: "none" }], { thread })
      .then((delivery) => delivery.sessionId)
      .catch(() => undefined);
  }
  if (sessionId) {
    const { sessions } = await import("eve/server");
    await sessions.end(sessionId, { reason: "owner reset" }).catch(() => undefined);
  }
  await thread.setState({ sessionId: undefined });
  await thread.post("ok, clean slate. i don't remember anything from before this.");
}

// New mentions and first DMs subscribe the thread, so replies there reach b without another mention.
bot.onNewMention(async (thread, message) => {
  await thread.subscribe();
  await handle(thread, message);
});

bot.onSubscribedMessage(handle);

// The owner approves or declines a Satellite's pairing request from the card b DMs them.
bot.onAction(["sat_pair", "sat_decline"], async (event) => {
  if (event.user.userId !== ownerId || !event.value || !event.thread) return;
  const { approvePairing, getSatellite, setStatus } = await import("../lib/satellites.js");
  const sat = await getSatellite(event.value);
  const edit = async (text: string) => {
    await event.adapter.editMessage(event.threadId, event.messageId, { markdown: text });
  };
  if (!sat || sat.status !== "pending") return edit("That pairing request already closed.");
  if (event.actionId === "sat_decline") {
    await setStatus(sat.id, "declined");
    return edit(`Declined Satellite *${sat.name}*.`);
  }
  await edit(`Pairing Satellite *${sat.name}*…`);
  try {
    const paired = await approvePairing(sat);
    await edit(`Paired Satellite *${sat.name}* at \`${paired.hostname}\`. It'll come online in a few seconds.`);
  } catch (error) {
    await edit(`Couldn't pair *${sat.name}*: ${String((error as Error).message).slice(0, 500)}`);
  }
});

// Button clicks on cards b drew with show_card reach b as a message. eve handles its own eve_input: buttons.
bot.onAction(async (event) => {
  if (event.actionId.startsWith("eve_input:") || event.actionId.startsWith("sat_")) return;
  if (!event.thread || event.user.isBot === true) return;
  const value = event.value ? ` with value "${event.value}"` : "";
  await send(`[clicked the "${event.actionId}" button${value} on your card]`, {
    thread: event.thread.toJSON(),
    auth: slackAuth(event.user.userId),
  });
});

// Tells b when someone edits a message in a thread it follows, with the text before and after.
bot.onMessageUpdated(async (thread, message, previous) => {
  if (message.author.isMe || message.author.isBot === true) return;
  if (!(await thread.isSubscribed())) return;
  const before = previous?.text ? `\nBefore: ${previous.text}` : "";
  await send(`[edited] <@${message.author.userId}> edited an earlier message.${before}\nAfter: ${message.text}`, {
    thread,
    auth: slackAuth(message.author.userId),
    idempotencyKey: `${message.id}:edit:${message.metadata.editedAt?.getTime() ?? message.text}`,
  });
});

export default channel;
