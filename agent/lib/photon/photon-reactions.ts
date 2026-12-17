// The owner's 🐛 tapback on WhatsApp or iMessage files that message as a bug report, the same path
// their Slack :bug: reaction takes (lib/slack/bug-reaction.ts) and report_issue shares (lib/reports.ts).
//
// Photon delivers a reaction as its own Message whose parentMessageId is the message reacted to, and
// the adapter (0.3.0) routes that to the Chat SDK's onReaction. A reaction is not a message, so
// without this nothing at all about a tapback reaches b. Only additions from the owner count: a
// removed reaction files nothing, and a guest's 🐛 is ignored.
//
// The notice goes back into the same chat, on the message they reacted to, so they see the report id
// where they're already looking. (Slack DMs theirs because Slack has a bell; WhatsApp is a phone.)

import { claimReaction, finishReaction } from "../slack/bug-reaction.js";
import { isPhotonOwner, photonAuth, type PhotonPlatform } from "../owner.js";
import { photon } from "./photon.js";
import { contentText, isPhotonMessageId } from "./photon-reply.js";
import { submitReport } from "../reports.js";

/** How the owner says "file a bug": WhatsApp and iMessage spell the bug differently per keyboard. */
const BUG_EMOJI = new Set(["bug", "beetle", "🐛", "🪲", "🐞"]);

/**
 * An emoji however it arrived: "🐛" raw, WhatsApp's ":bug:", or the Chat SDK's "{{emoji:bug}}".
 * Names are compared lowercased, so ":Bug:" and "bug" are the same thing.
 */
export function emojiName(raw: string): string {
  const trimmed = raw.trim().replace(/^\{\{emoji:(.*)\}\}$/, "$1");
  return trimmed.replace(/^:+/, "").replace(/:+$/, "").toLowerCase();
}

/** True when a reaction means "file a bug". */
export function isBugReaction(raw: string): boolean {
  return BUG_EMOJI.has(emojiName(raw));
}

/** A reaction flattened to what filing a report needs. The channel builds it from the adapter's event. */
export type ReactionEvent = {
  /** True for a reaction added, false for one taken back. */
  added: boolean;
  /** The emoji as the adapter spelled it. */
  emoji: string;
  /** The message reacted to. */
  messageId: string;
  /** The handle of whoever reacted, as Photon names them. */
  handle?: string;
  /** Photon platform of the reaction, and the Space it happened in. */
  platform?: string;
  spaceId?: string;
  /** The Agent User that received it, which is who a notice is sent as. */
  agentUserId?: string;
};

export type ReactedMessage = { platform: PhotonPlatform; spaceId: string; agentUserId: string; messageId: string; handle: string };

/** The message a 🐛 reaction points at, or null when this reaction should file nothing. */
export function bugReactionTarget(event: ReactionEvent, owner: (platform: PhotonPlatform, handle: string) => boolean = isPhotonOwner): ReactedMessage | null {
  if (!event.added) return null;
  if (event.platform !== "whatsapp" && event.platform !== "imessage") return null;
  if (!event.messageId || !event.spaceId || !event.agentUserId || !event.handle) return null;
  // Only a real Photon message can be read back, and a wamid or an iMessage GUID can't.
  if (!isPhotonMessageId(event.messageId)) return null;
  if (!owner(event.platform, event.handle)) return null;
  if (!isBugReaction(event.emoji)) return null;
  return { platform: event.platform, spaceId: event.spaceId, agentUserId: event.agentUserId, messageId: event.messageId, handle: event.handle };
}

/** What details says where the message's text would be, when it had none. */
export const NO_TEXT = "(no text: a voice note, a photo, or nothing at all)";

/** The report body: what was said, and enough to find it again. */
export function reactionDetails(target: ReactedMessage, message: { content?: unknown; createdAt?: string } | undefined): string {
  const text = (contentText(message?.content) ?? "").trim();
  return [
    `Filed from raygen's 🐛 reaction on a ${target.platform} message.`,
    "",
    text || NO_TEXT,
    "",
    `Platform: ${target.platform}`,
    `Message: ${target.messageId}`,
    `Space: ${target.spaceId}`,
    ...(message?.createdAt ? [`Sent: ${message.createdAt}`] : []),
  ]
    .join("\n")
    .slice(0, 8000);
}

/** The title: the whole first line of the message, never clipped (owner request, 2026-12-11). */
export function reactionTitle(target: ReactedMessage, message: { content?: unknown } | undefined): string {
  const line = (contentText(message?.content) ?? "")
    .split("\n")
    .map((each) => each.trim())
    .find((each) => each.length > 0);
  return line ?? `a ${target.platform} message with no text`;
}

/** What they see in the chat: the report id, on the message they reacted to. */
export function reactionNotice(reportId: string): string {
  return `🐛 filed as \`${reportId}\``;
}

/** One message from Photon, for the text on it. Undefined when it can't be read. */
async function readMessage(messageId: string) {
  try {
    const response = await photon("GET", `/messages/${messageId}`);
    if (!response.ok) return undefined;
    return (await response.json()) as { content?: unknown; createdAt?: string; sentBy?: { handle?: string } };
  } catch {
    return undefined;
  }
}

/** Posts a line into the Space, quoting the message reacted to. */
async function tell(target: ReactedMessage, text: string) {
  await photon("POST", "/messages", {
    spaceId: target.spaceId,
    senderId: target.agentUserId,
    parentMessageId: target.messageId,
    content: { type: "text", format: "markdown", text },
  });
}

export type PhotonBugResult = { status: "ignored"; reason: string } | { status: "duplicate" } | { status: "filed"; reportId: string };

/**
 * Files the report and says so in the chat. `claim`, `file`, `read` and `notice` are injectable so the
 * filter, the dedupe and the failure path can be tested with no Postgres, no Photon and no webhook.
 */
export async function handlePhotonBugReaction(input: {
  event: ReactionEvent;
  owner?: (platform: PhotonPlatform, handle: string) => boolean;
  claim?: (platform: string, messageId: string) => Promise<boolean>;
  finish?: (platform: string, messageId: string, reportId: string | null) => Promise<void>;
  file?: typeof submitReport;
  read?: (messageId: string) => Promise<{ content?: unknown; createdAt?: string; sentBy?: { handle?: string } } | undefined>;
  notice?: (target: ReactedMessage, text: string) => Promise<void>;
}): Promise<PhotonBugResult> {
  const owner = input.owner ?? isPhotonOwner;
  const target = bugReactionTarget(input.event, owner);
  if (!target) return { status: "ignored", reason: "not the owner adding a 🐛 reaction to a WhatsApp or iMessage message" };

  // The Slack reaction's table, keyed by platform and message id: one row per message, so a Photon
  // redelivery or a second tapback files once.
  const claim = input.claim ?? ((platform: string, messageId: string) => claimReaction(platform, messageId));
  const finish = input.finish ?? ((platform: string, messageId: string, reportId: string | null) => finishReaction(platform, messageId, reportId));
  const file = input.file ?? submitReport;
  const read = input.read ?? readMessage;
  const notice = input.notice ?? tell;

  if (!(await claim(target.platform, target.messageId))) return { status: "duplicate" };

  const message = await read(target.messageId);
  let reportId: string;
  try {
    const sender = message?.sentBy?.handle;
    ({ id: reportId } = await file({
      kind: "bug",
      title: reactionTitle(target, message),
      details: reactionDetails(target, message),
      // No session: a tapback isn't a conversation turn.
      sessionId: null,
      auth: photonAuth(target.platform, target.handle),
      idempotencyKey: `bug-reaction:${target.platform}:${target.messageId}`,
      where: { source: `${target.platform} 🐛 reaction`, spaceId: target.spaceId, messageId: target.messageId },
      // As on Slack: a 🐛 on someone else's message (b's own reply, a guest in a group) asks first.
      reactionFromOwner: !!sender && owner(target.platform, sender),
    }));
  } catch (error) {
    // Not filed, so give the claim back: a later tapback on the same message can try again.
    await finish(target.platform, target.messageId, null).catch(() => undefined);
    throw error;
  }

  await finish(target.platform, target.messageId, reportId);
  // The report is filed whether or not the chat takes the notice, so a refusal here is only logged.
  await notice(target, reactionNotice(reportId)).catch((error) => {
    console.error(`photon reaction: filed ${reportId} but couldn't say so in the chat`, error);
  });
  return { status: "filed", reportId };
}
