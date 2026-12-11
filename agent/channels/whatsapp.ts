import { createPostgresState } from "@chat-adapter/state-pg";
import { createPhotonAdapter, type PhotonMessage, type PhotonThreadId } from "@photon-ai/chat-adapter";
import type { Adapter, Message, Thread } from "chat";
import { chatSdkChannel, messageContentOf } from "eve/channels/chat-sdk";

import { delegateAuth, isPhotonOwner, photonAuth, type PhotonPlatform } from "../lib/owner";
import { NOTHING_OPEN } from "../lib/call-ends";
import { photon, platformOfAgent, rememberPlatform } from "../lib/photon";
import { isPhotonMessageId, replyContext, sendQuoted } from "../lib/photon-reply";

// Like Slack, only the owner gets a session; anyone else costs model tokens and adds nothing.
const GATED_REPLY = "hey! b only replies to the owner these days. nothing personal, they're just expensive to poke 👋";

function photonAdapter() {
  // Adapter 0.3.0's class leaves out reply(), though its send route and this file's own overrides
  // provide everything one needs, so say it has one.
  const adapter = createPhotonAdapter() as ReturnType<typeof createPhotonAdapter> & {
    reply?: Adapter<PhotonThreadId, PhotonMessage>["reply"];
  };
  // Photon renders a card from its title and text only, which drops the numbered options eve puts
  // in an approval's fallbackText, so post that text instead.
  const postMessage = adapter.postMessage.bind(adapter);
  adapter.postMessage = async (threadId, message) => {
    // Nothing eve posts on its own (notices, approvals, sign-in links) may be mailed to whoever
    // wrote in. b emails only through send_email.
    if ((await platformOfAgent(adapter.decodeThreadId(threadId).agentUserId)) === "email") {
      throw new Error("b doesn't post into email threads; it replies with send_email");
    }
    const sent = await postMessage(
      threadId,
      typeof message === "object" && "card" in message && message.fallbackText
        ? { markdown: message.fallbackText }
        : message,
    );
    // Photon keeps the typing bubble up until told otherwise; a tool call that follows starts it again.
    await setTyping(threadId, false);
    return sent;
  };
  // Adapter 0.3.0 calls typing and read routes Photon has since removed; both are now message content.
  adapter.startTyping = (threadId) => setTyping(threadId, true);
  // Adapter 0.3.0 has no reply at all, so the Chat SDK's thread.reply() throws. Photon quotes a message
  // by naming it as the parent of the new one, which its send route takes on any platform b runs on.
  adapter.reply = async (threadId, messageId, message) => {
    const { spaceId, agentUserId } = adapter.decodeThreadId(threadId);
    if ((await platformOfAgent(agentUserId).catch(() => null)) === "email") {
      throw new Error("b doesn't post into email threads; it replies with send_email");
    }
    if (!isPhotonMessageId(messageId)) throw new Error(`${messageId} isn't a Photon message id, so there is nothing to quote`);
    const text =
      typeof message === "string"
        ? message
        : "raw" in message
          ? message.raw
          : "markdown" in message
            ? message.markdown
            : "card" in message
              ? (message.fallbackText ?? "")
              : "";
    if (!text.trim()) throw new Error("a quoted reply needs text to send");
    const raw = await sendQuoted({ spaceId, senderId: agentUserId, parentId: messageId, text });
    await setTyping(threadId, false);
    return { id: raw.id, threadId, raw };
  };
  adapter.markAsRead = async (threadId, messageId) => {
    const { spaceId, agentUserId } = adapter.decodeThreadId(threadId);
    await sendContent(spaceId, agentUserId, { type: "message.read" }, messageId);
  };
  async function setTyping(threadId: string, active: boolean) {
    const { spaceId, agentUserId } = adapter.decodeThreadId(threadId);
    if ((await platformOfAgent(agentUserId).catch(() => null)) === "email") return;
    await sendContent(spaceId, agentUserId, { type: "typing", active });
  }
  return Object.assign(adapter, { stopTyping: (threadId: string) => setTyping(threadId, false) });
}

const adapter = photonAdapter();

// What b says when a turn turns into real work before it has said anything itself.
const HEADS_UP = ["on it", "on it, one sec", "doing that now", "working on it", "one sec"];

// Sends typing or a read receipt. Neither is worth retrying or failing a turn over.
async function sendContent(spaceId: string, senderId: string, content: object, parentMessageId?: string) {
  await photon("POST", "/messages", { spaceId, senderId, content, ...(parentMessageId && { parentMessageId }) }).catch(
    () => undefined,
  );
}

// Photon has bursts of 502s that drop a reply outright. Retry one text at a time on a 5xx, so texts that
// already went out are never sent twice; a 4xx won't get better and throws at once. Short waits, since eve
// stops waiting for a channel handler after 30 seconds.
async function postWithRetry(thread: Thread, text: string) {
  for (const delay of [1_000, 3_000, 6_000, 0]) {
    try {
      return await thread.post({ markdown: text });
    } catch (error) {
      if (!delay || !/\b5\d\d\b/.test(String((error as Error)?.message ?? error))) throw error;
      console.warn("photon post failed, retrying", { delay, error: String(error).slice(0, 200) });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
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
