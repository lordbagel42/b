// Quoted replies on WhatsApp and iMessage, both ways. Photon marks a reply with the id of the message
// it answers, and nothing else, so b says which message that was in the line it is shown, and sets the
// same field on a send to quote one back.
import type { PhotonMessage } from "@photon-ai/chat-adapter";

import { photonJson } from "./photon.js";

// Photon's canonical Message ID, as its API schema spells it.
const ID = /^pho_msg_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

export const isPhotonMessageId = (id: string) => ID.test(id.trim());

/** A Photon Message, as much of it as a reply header needs. */
export type ParentMessage = {
  id?: string;
  createdAt?: string;
  content?: unknown;
  sentBy?: { id?: string; handle?: string };
};

/** The text inside a message's content: one text part, a quoted reply, or a group of parts. */
export function contentText(content: unknown, depth = 0): string | undefined {
  if (!content || typeof content !== "object" || depth > 3) return undefined;
  const part = content as { type?: unknown; text?: unknown; content?: unknown; parts?: unknown };
  if (part.type === "text" && typeof part.text === "string") return part.text;
  if (part.type === "reply") return contentText(part.content, depth + 1);
  if (Array.isArray(part.parts)) {
    const texts = part.parts.map((each) => contentText(each, depth + 1)).filter((each): each is string => !!each);
    if (texts.length > 0) return texts.join("\n");
  }
  return undefined;
}

// Long enough to tell two similar messages apart, short enough that a quoted essay doesn't cost a turn.
const CLIP = 240;

/** ISO time as b writes times: `2026-12-11 03:12 UTC`, or nothing when it isn't a time. */
function utc(iso: string | undefined) {
  if (!iso || Number.isNaN(Date.parse(iso))) return "";
  return ` at ${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/** The parent's text on one line inside quotes, clipped when it is long. */
function said(content: unknown) {
  const text = contentText(content)?.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return `: "${text.length > CLIP ? `${text.slice(0, CLIP)}…` : text}"`;
}

/**
 * One line naming the message a message answers: whose it was, when, its id, and what it said. The id
 * is always there and always cheap; the text needs a lookup that can fail, and then b at least gets
 * the id to search its own transcript for.
 */
export function describeParent(parent: ParentMessage | undefined, parentId: string, selfId: string) {
  const handle = parent?.sentBy?.handle;
  const who = !parent?.sentBy ? "a message" : parent.sentBy.id === selfId ? "b's message" : `${handle ? `${handle}'s` : "their"} message`;
  return `[replying to ${who}${utc(parent?.createdAt)} (${parentId})${said(parent?.content)}]`;
}

/**
 * The message a reply answers, straight from Photon: its webhook carries the parent's id and nothing
 * else. One call, only when a message is a reply, and a slow or failed one leaves the id rather than
 * holding up the turn: the message someone sends now matters more than the one they quoted.
 */
export async function quotedMessage(parentId: string, signal?: AbortSignal): Promise<ParentMessage | undefined> {
  if (!isPhotonMessageId(parentId)) return undefined;
  const timeout = AbortSignal.timeout(2_500);
  return photonJson<ParentMessage>("GET", `/messages/${parentId.trim()}`, undefined, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => undefined);
}

/**
 * Sends `text` as a quoted reply to `parentId`, which is how Photon quotes: the parent's id on the new
 * message, and the platforms render it as they render their own. Deliberately not retried here: the
 * caller decides, and a quote that fails must not turn into a second copy of the text.
 */
export async function sendQuoted({ spaceId, senderId, parentId, text }: { spaceId: string; senderId: string; parentId: string; text: string }) {
  return photonJson<PhotonMessage>("POST", "/messages", {
    spaceId,
    senderId,
    content: { type: "text", format: "markdown", text },
    parentMessageId: parentId,
  });
}

/** The header line for an inbound message that answers another, or "" when it answers nothing. */
export async function replyContext(parentId: string, selfId: string, signal?: AbortSignal): Promise<string> {
  const parent = await quotedMessage(parentId, signal);
  return describeParent(parent, parentId.trim(), selfId);
}

/**
 * Why this send can't quote `replyTo`, or undefined when it can. Photon sets a parent on any platform
 * it carries, but only WhatsApp and iMessage are b's personal lines; an email reply is its own thing
 * (send_email) and a text has no quoting at all.
 */
export function replyToProblem(app: string, replyTo: string): string | undefined {
  const quote = replyTo.trim();
  if (!quote) return undefined;
  if (app !== "whatsapp" && app !== "imessage") {
    return `reply_to works on WhatsApp and iMessage only: ${app} has no quoted reply b can set. Nothing was sent.`;
  }
  if (!isPhotonMessageId(quote)) {
    return `${quote} isn't a Photon message id (pho_msg_…), so there's nothing to quote. Nothing was sent.`;
  }
  return undefined;
}
