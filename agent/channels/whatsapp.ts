import { createPostgresState } from "@chat-adapter/state-pg";
import { createPhotonAdapter, type PhotonMessage } from "@photon-ai/chat-adapter";
import type { Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

import { isPhotonOwner, photonAuth, type PhotonPlatform } from "../lib/owner";

// Like Slack, only the owner gets a session; anyone else costs model tokens and adds nothing.
const GATED_REPLY = "hey! b only replies to his owner these days. nothing personal, he's just expensive to poke 👋";

function photonAdapter() {
  const adapter = createPhotonAdapter();
  // Photon renders a card from its title and text only, which drops the numbered options eve puts
  // in an approval's fallbackText, so post that text instead.
  const postMessage = adapter.postMessage.bind(adapter);
  adapter.postMessage = (threadId, message) =>
    postMessage(
      threadId,
      typeof message === "object" && "card" in message && message.fallbackText
        ? { markdown: message.fallbackText }
        : message,
    );
  // Adapter 0.3.0 calls typing and read routes Photon has since removed; both are now message content.
  adapter.startTyping = async (threadId) => {
    const { spaceId, agentUserId } = adapter.decodeThreadId(threadId);
    await sendContent(spaceId, agentUserId, { type: "typing", active: true });
  };
  adapter.markAsRead = async (threadId, messageId) => {
    const { spaceId, agentUserId } = adapter.decodeThreadId(threadId);
    await sendContent(spaceId, agentUserId, { type: "message.read" }, messageId);
  };
  return adapter;
}

// Sends typing or a read receipt. Neither is worth retrying or failing a turn over.
async function sendContent(spaceId: string, senderId: string, content: object, parentMessageId?: string) {
  const project = process.env.PHOTON_PROJECT_ID;
  await fetch(`https://api.photon.codes/v1/projects/${project}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.PHOTON_API_KEY}`,
      "content-type": "application/json",
      "photon-version": "2026-07-01",
      "idempotency-key": crypto.randomUUID(),
    },
    body: JSON.stringify({ spaceId, senderId, content, ...(parentMessageId && { parentMessageId }) }),
  });
}

export const { bot, channel, send } = chatSdkChannel({
  userName: "b",
  // Photon 2.0, for personal WhatsApp and iMessage despite this file's name, which keeps existing
  // sessions. Served at /eve/v1/photon; reads PHOTON_PROJECT_ID, PHOTON_API_KEY, and PHOTON_WEBHOOK_SECRET.
  adapters: { photon: photonAdapter() },
  // Its own key prefix, so Photon threads never collide with Slack's in the shared table.
  state: createPostgresState({ keyPrefix: "photon" }),
  // WhatsApp and iMessage can't edit a sent message, so each reply posts once when the turn ends.
  streaming: false,
});

// Personal WhatsApp and iMessage, the two Photon platforms with typing and read receipts.
// WhatsApp Business on Photon lacks both, and SMS is spoofable. Photon names senders by their
// handle: an E.164 number, or an email on iMessage.
function platformOf(message: Message): PhotonPlatform | null {
  if (message.author.isMe || message.author.isBot === true) return null;
  const { platform } = message.raw as PhotonMessage;
  return platform === "whatsapp" || platform === "imessage" ? platform : null;
}

function fromOwner(platform: PhotonPlatform, message: Message) {
  return isPhotonOwner(platform, message.author.userName);
}

async function handle(platform: PhotonPlatform, thread: Thread, message: Message) {
  // Only direct chats: send_message DMs people, it doesn't post into groups.
  if (thread.id.endsWith(":direct")) {
    const { rememberChat } = await import("../lib/photon-chats.js");
    await rememberChat(platform, message.author.userName, thread.id).catch(() => undefined);
  }
  await send(messageContentOf(message), {
    thread,
    auth: photonAuth(platform, message.author.userName),
    idempotencyKey: message.id,
  });
  // Read receipts once b has taken the message; a chat that doesn't support them just refuses.
  await thread.adapter.markAsRead?.(thread.id, message.id).catch(() => undefined);
}

// A first DM counts as a mention; subscribing sends the owner's later messages to b too.
bot.onNewMention(async (thread: Thread<{ gated?: boolean }>, message) => {
  const platform = platformOf(message);
  if (!platform) return;
  if (!fromOwner(platform, message)) {
    // Once per chat, so b can't ping-pong with another auto-responder.
    if ((await thread.state)?.gated) return;
    await thread.setState({ gated: true });
    await thread.post(GATED_REPLY);
    return;
  }
  await thread.subscribe();
  await handle(platform, thread, message);
});

// In a group the owner brought b into, everyone else's messages stay out of the owner's session.
bot.onSubscribedMessage(async (thread, message) => {
  const platform = platformOf(message);
  if (platform && fromOwner(platform, message)) await handle(platform, thread, message);
});

export default channel;
