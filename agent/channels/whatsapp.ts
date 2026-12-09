import { createPostgresState } from "@chat-adapter/state-pg";
import { createPhotonAdapter, type PhotonMessage } from "@photon-ai/chat-adapter";
import { NotImplementedError, type Message, type Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

import { ownerWhatsApp, whatsappAuth } from "../lib/owner";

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
  // Photon 2.0 refuses typing on WhatsApp Business ("cannot be sent to this Space"), so tell eve it's
  // unsupported; eve then stops trying instead of logging a failed call every turn.
  adapter.startTyping = async () => {
    throw new NotImplementedError("Photon has no typing indicator on WhatsApp Business.", "startTyping");
  };
  return adapter;
}

export const { bot, channel, send } = chatSdkChannel({
  userName: "b",
  // Photon 2.0. Served at /eve/v1/photon; reads PHOTON_PROJECT_ID, PHOTON_API_KEY, and PHOTON_WEBHOOK_SECRET.
  adapters: { photon: photonAdapter() },
  // Its own key prefix, so Photon threads never collide with Slack's in the shared table.
  state: createPostgresState({ keyPrefix: "photon" }),
  // WhatsApp can't edit a sent message, so each reply posts once when the turn ends.
  streaming: false,
});

// Only the owner, texting b on WhatsApp, even if the Photon project has other platforms connected.
// Photon names WhatsApp senders by their E.164 phone number.
function fromWhatsApp(message: Message) {
  if (message.author.isMe || message.author.isBot === true) return false;
  return (message.raw as PhotonMessage).platform.startsWith("whatsapp");
}

function fromOwner(message: Message) {
  return !!ownerWhatsApp && message.author.userName === ownerWhatsApp;
}

async function handle(thread: Thread, message: Message) {
  await send(messageContentOf(message), {
    thread,
    auth: whatsappAuth(message.author.userName),
    idempotencyKey: message.id,
  });
}

// A first DM counts as a mention; subscribing sends the owner's later messages to b too.
bot.onNewMention(async (thread: Thread<{ gated?: boolean }>, message) => {
  if (!fromWhatsApp(message)) return;
  if (!fromOwner(message)) {
    // Once per chat, so b can't ping-pong with another auto-responder.
    if ((await thread.state)?.gated) return;
    await thread.setState({ gated: true });
    await thread.post(GATED_REPLY);
    return;
  }
  await thread.subscribe();
  await handle(thread, message);
});

// In a group the owner brought b into, everyone else's messages stay out of the owner's session.
bot.onSubscribedMessage(async (thread, message) => {
  if (fromWhatsApp(message) && fromOwner(message)) await handle(thread, message);
});

export default channel;
