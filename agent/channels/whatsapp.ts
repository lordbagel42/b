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

// Each paragraph becomes its own text, like a person sending several short messages. A fenced code
// block stays in one message even when it has blank lines.
function texts(markdown: string) {
  const parts: string[] = [];
  let current = "";
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === "") {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += `${line}\n`;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export const { bot, channel, send } = chatSdkChannel({
  userName: "b",
  // Photon 2.0, for personal WhatsApp and iMessage despite this file's name, which keeps existing
  // sessions. Served at /eve/v1/photon; reads PHOTON_PROJECT_ID, PHOTON_API_KEY, and PHOTON_WEBHOOK_SECRET.
  adapters: { photon: photonAdapter() },
  // Its own key prefix, so Photon threads never collide with Slack's in the shared table.
  state: createPostgresState({ keyPrefix: "photon" }),
  // WhatsApp and iMessage can't edit a sent message, so each text posts once it's complete.
  streaming: false,
  events: {
    // Without streaming, eve would drop text written before a tool call ("on it") and post the
    // answer as one block. Post both as they finish, a paragraph per message.
    async "content.completed"({ data }, { channel }) {
      if (data.kind !== "text" || typeof data.value !== "string" || !channel.thread) return;
      // Keeps typing showing while the tool that follows runs.
      const reply = data.phase === "reply";
      channel.state.pendingToolCallMessage = reply ? null : data.value.trim() || null;
      try {
        for (const text of texts(data.value)) await channel.thread.post({ markdown: text });
      } catch (error) {
        // Throwing would retry the step and resend the texts that did go out, which WhatsApp can't
        // take back. Instead, like eve's default: log it, and for an answer say so here and tell b
        // on the next message that its owner never saw it.
        const errorId = crypto.randomUUID();
        console.error("whatsapp send failed", { errorId, reply, error });
        if (!reply) return;
        channel.state.undeliveredReplyErrorId = errorId;
        await channel.thread
          .post(`I finished, but couldn't deliver my whole answer (error id \`${errorId}\`). Ask me to resend it.`)
          .catch(() => undefined);
      }
    },
  },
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
