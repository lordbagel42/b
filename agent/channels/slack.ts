import { createSlackAdapter } from "@chat-adapter/slack";
import { createPostgresState } from "@chat-adapter/state-pg";
import { connectSlackAdapter } from "@vercel/connect/chat";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

import { ownerSlackId as ownerId, repliesAllowed, slackAuth } from "../lib/owner";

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
  const baseEndTyping = adapter.endTyping?.bind(adapter);
  // Ack affordance: eyes on the message that started the turn while b works, removed when the
  // turn finishes — the user always knows their message was seen and is being worked on. Tied to
  // the typing lifecycle so it self-heals: a stale ack from a crashed turn gets swapped for the
  // current message on the next startTyping.
  const ACK_EMOJI = ":eyes:";
  const ackedMessages = new Map<string, string>(); // threadId -> messageId carrying the ack
  adapter.startTyping = async (threadId, status, options) => {
    const ackMessageId = options?.messageId;
    const previousAck = ackedMessages.get(threadId);
    if (ackMessageId && previousAck !== ackMessageId) {
      if (previousAck) await adapter.removeReaction(threadId, previousAck, ACK_EMOJI).catch(() => undefined);
      ackedMessages.set(threadId, ackMessageId);
      await adapter.addReaction(threadId, ackMessageId, ACK_EMOJI).catch(() => undefined);
    }
    return startTyping(threadId, status && status.length > 50 ? `${status.slice(0, 49)}…` : status, options);
  };
  adapter.endTyping = async (threadId, status) => {
    const ackMessageId = ackedMessages.get(threadId);
    ackedMessages.delete(threadId);
    if (ackMessageId) await adapter.removeReaction(threadId, ackMessageId, ACK_EMOJI).catch(() => undefined);
    await baseEndTyping?.(threadId, status);
  };
  // DM messages outside a thread map to the conversation (`slack:D…:`), but clicks on them map to
  // `slack:D…:<message ts>`, so approval buttons in DMs never reached the session. Route them the same way.
  const blockActions = adapter as unknown as {
    handleBlockActions(payload: SlackActionPayload, options: unknown): unknown;
    encodeThreadId(parts: { channel: string; threadTs: string }): unknown;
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

// Sent from the channel layer when someone outside the allowlist pings b: no session, no
// model tokens. Everything past this point is reserved for the owner and the allowlist.
const GATED_REPLY = "hey! b only replies to his owner these days — nothing personal, he's just expensive to poke :wave:";

const RESET = /^\s*\/?reset\s*$/i;
// Owner-only bail-out: "leave", "leave thread", "leave this thread", "stop listening", with or
// without a leading slash and trailing punctuation. Matched whole-message so "leave the door open"
// and friends don't trigger it.
const LEAVE = /^\s*\/?(?:leave(?:\s+(?:this|the)\s+thread)?|stop listening(?:\s+to\s+this\s+thread)?)\s*[.!?]?\s*$/i;

async function handle(thread: Thread<{ sessionId?: string }>, message: Message) {
  // Never answer bots, including b itself, so two bots can't talk to each other forever.
  if (message.author.isMe || message.author.isBot === true) return;
  if (RESET.test(message.text) && message.author.userId === ownerId) return reset(thread);
  if (LEAVE.test(message.text) && message.author.userId === ownerId) return leave(thread);
  if (!repliesAllowed(message.author.userId)) {
    // A thread subscribed before the gate existed: detach it for good on the next message.
    await thread.unsubscribe().catch(() => undefined);
    await thread.post(GATED_REPLY);
    return;
  }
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

// Owner told b to leave this thread: unsubscribe and end the session BEFORE anything else is
// forwarded, so b is fully deaf here. A fresh @mention later starts a brand-new session.
async function leave(thread: Thread<{ sessionId?: string }>) {
  await thread.unsubscribe();
  const sessionId = (await thread.state)?.sessionId;
  if (sessionId) {
    const { sessions } = await import("eve/server");
    await sessions.end(sessionId, { reason: "owner left the thread" }).catch(() => undefined);
  }
  await thread.setState({ sessionId: undefined });
  await thread.post("left. i won't see anything else in this thread — @ me fresh if you need me back.");
}

// New mentions and first DMs subscribe the thread, so replies there reach b without another mention.
bot.onNewMention(async (thread, message) => {
  // The reply gate lives here, before subscribe(): nobody outside the allowlist ever creates
  // a session or gets more than the one canned line.
  if (message.author.isMe || message.author.isBot === true) return;
  if (!repliesAllowed(message.author.userId)) {
    await thread.post(GATED_REPLY);
    return;
  }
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
  // Card clicks used to open a session for anyone; now they cost nothing unless allowed.
  if (!repliesAllowed(event.user.userId)) return;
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
  if (!repliesAllowed(message.author.userId)) return;
  const before = previous?.text ? `\nBefore: ${previous.text}` : "";
  await send(`[edited] <@${message.author.userId}> edited an earlier message.${before}\nAfter: ${message.text}`, {
    thread,
    auth: slackAuth(message.author.userId),
    idempotencyKey: `${message.id}:edit:${message.metadata.editedAt?.getTime() ?? message.text}`,
  });
});

export default channel;
