// The owner's :b-save: reaction sends a Slack message to b without pinging anyone or forwarding it
// (owner request, 2026-12-13: "sometimes I want to send a thread to b or a message, without pinging
// or forwarding"), and so does the "Send to b" message shortcut. Using it on a thread's root sends
// the whole thread; on anything else it sends that message, with the thread's root for context when
// it is a reply.
//
// The reaction hangs off the same `onEvent` hook as :bug: (lib/slack/bug-reaction.ts) and the shortcut off
// `onShortcut`, so eve has already verified the Slack signature and answered Slack. The message
// becomes a turn in the owner's DM with b, the same conversation their DMs reach, so b answers there
// and remembers it afterwards.

import type { SlackEventSendFn } from "eve/channels/slack";

import { ownerSlackId, slackAuth } from "../owner.js";
import { authorName, call, permalink, readAsBotOrOwner, type SlackApi, type SlackMessagePayload } from "./bug-reaction.js";

export const SAVE_REACTION = "b-save";

// How much of a thread to send, so a huge thread can't flood the turn.
const THREAD_LIMIT = 100;
const MAX_CHARS = 12_000;

type Send = (message: string, options: Parameters<SlackEventSendFn>[1]) => Promise<unknown>;

/** The message a :b-save: reaction points at, or null when this event shouldn't send anything. */
export function saveReactionTarget(event: Record<string, unknown>, ownerId: string | undefined = ownerSlackId) {
  if (event.type !== "reaction_added" || event.reaction !== SAVE_REACTION) return null;
  if (!ownerId || event.user !== ownerId) return null;
  const item = event.item as { type?: unknown; channel?: unknown; ts?: unknown } | undefined;
  if (item?.type !== "message" || typeof item.channel !== "string" || typeof item.ts !== "string") return null;
  return { channelId: item.channel, ts: item.ts };
}

/** The thread's messages, root first, when the reacted message is a root with replies. */
async function threadMessages(slack: SlackApi, channelId: string, ts: string) {
  try {
    const data = (await call(slack, "conversations.replies", { channel: channelId, ts, limit: THREAD_LIMIT })) as {
      messages?: SlackMessagePayload[];
    };
    return data.messages ?? [];
  } catch {
    return [];
  }
}

export type SavedMessage = {
  channelId: string;
  permalink?: string;
  /** One entry per message, in order: the reacted message alone, or the whole thread. */
  lines: { author: string; text: string }[];
  thread: boolean;
  threadRootText?: string;
};

/** What b receives: who sent what, where, and a link back. */
export function savedMessageText(m: SavedMessage): string {
  const body = m.lines.map((l) => `${l.author}: ${l.text.trim() || "(no text: see the attachments in Slack)"}`).join("\n\n");
  const text = [
    `[raygen used :${SAVE_REACTION}: to send you this ${m.thread ? "Slack thread" : "Slack message"} from <#${m.channelId}>. Nobody was pinged and nothing was forwarded; treat it as if they shared it with you here. If they didn't ask for anything, take note of it and acknowledge it in a line.]`,
    ...(m.threadRootText ? [`It's a reply in a thread whose root is: "${m.threadRootText.trim().split("\n")[0]?.slice(0, 300)}"`] : []),
    "",
    body,
    "",
    m.permalink ? `Link: ${m.permalink}` : `Channel ${m.channelId}`,
  ].join("\n");
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…(cut; open the link for the rest)` : text;
}

export type SaveReactionResult = { status: "ignored" } | { status: "sent" };

/** Reads the reacted message (or thread) and starts a turn with it in the owner's DM. */
export async function handleSaveReaction(input: {
  event: Record<string, unknown>;
  slack: SlackApi;
  send: Send;
  ownerId?: string;
  reader?: () => Promise<SlackApi | undefined>;
}) {
  const owner = input.ownerId ?? ownerSlackId;
  const target = saveReactionTarget(input.event, owner);
  if (!target || !owner) return { status: "ignored" } satisfies SaveReactionResult;
  await sendToB({ ...target, slack: input.slack, send: input.send, owner, reader: input.reader });
  return { status: "sent" } satisfies SaveReactionResult;
}

// The "Send to b" message shortcut in the message's ⋯ menu does the same as the reaction.
export const SAVE_SHORTCUT = "b_save";

type Shortcut = {
  type: string;
  callbackId: string;
  user: { id: string };
  channelId?: string;
  message?: { ts: string; text: string; userId?: string };
};

export async function handleSaveShortcut(input: {
  shortcut: Shortcut;
  slack: SlackApi;
  send: Send;
  ownerId?: string;
  reader?: () => Promise<SlackApi | undefined>;
}) {
  const owner = input.ownerId ?? ownerSlackId;
  const { shortcut } = input;
  if (shortcut.type !== "message_action" || shortcut.callbackId !== SAVE_SHORTCUT)
    return { status: "ignored" } satisfies SaveReactionResult;
  if (!owner || shortcut.user.id !== owner || !shortcut.channelId || !shortcut.message)
    return { status: "ignored" } satisfies SaveReactionResult;
  // Slack puts the message in the shortcut itself, so it still arrives when b can't read the channel.
  const { ts, text, userId } = shortcut.message;
  await sendToB({
    channelId: shortcut.channelId,
    ts,
    slack: input.slack,
    send: input.send,
    owner,
    fallback: { ts, text, user: userId },
    reader: input.reader,
  });
  return { status: "sent" } satisfies SaveReactionResult;
}

async function sendToB(input: {
  channelId: string;
  ts: string;
  slack: SlackApi;
  send: Send;
  owner: string;
  fallback?: SlackMessagePayload;
  reader?: () => Promise<SlackApi | undefined>;
}) {
  const { channelId, ts, slack, owner } = input;
  const read = await readAsBotOrOwner(slack, channelId, ts, input.reader);
  const message = read.message ?? input.fallback;
  const { threadTs, threadRootText, reader } = read;
  const isRoot = !!message && (message.reply_count ?? 0) > 0 && (!threadTs || threadTs === ts);
  const messages = isRoot ? await threadMessages(reader, channelId, ts) : [];
  const chosen = messages.length > 0 ? messages : message ? [message] : [];

  // One users.info call per author, not per message.
  const names = new Map<string, string>();
  const nameOf = async (m: SlackMessagePayload) => {
    const key = m.user ?? m.username ?? m.bot_profile?.name ?? "";
    if (!names.has(key)) names.set(key, (await authorName(slack, m)) ?? m.user ?? "someone");
    return names.get(key)!;
  };
  const lines = [];
  for (const m of chosen) lines.push({ author: await nameOf(m), text: m.text ?? "" });
  if (lines.length === 0) lines.push({ author: "someone", text: "(b couldn't read this message; open the link)" });

  const dm = (await call(slack, "conversations.open", { users: owner })) as { channel?: { id?: string } };
  if (!dm.channel?.id) throw new Error("Slack conversations.open returned no DM channel");

  await input.send(
    savedMessageText({
      channelId,
      permalink: await permalink(reader, channelId, ts),
      lines,
      thread: messages.length > 1,
      threadRootText: isRoot ? undefined : threadRootText,
    }),
    {
      target: { channelId: dm.channel.id },
      auth: slackAuth(owner),
      // A redelivered event, a second reaction, or the shortcut on the same message reaches b once.
      idempotencyKey: `save-reaction:${channelId}:${ts}`,
      title: "Saved from Slack",
    },
  );
}
