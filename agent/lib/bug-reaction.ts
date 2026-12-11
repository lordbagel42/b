// The owner's :bug: reaction turns any Slack message into a bug report, through the same path
// report_issue uses (submitReport, in lib/reports.ts). It hangs off eve's Slack channel `onEvent`
// hook, which is where raw Events API callbacks that no message hook handles end up.
//
// eve verifies the Slack signature and answers Slack before any of this runs: the webhook returns
// 200 immediately and the handler runs inside waitUntil(), so a slow report never makes Slack
// retry. That is also why there is no signature check here - by the time the envelope reaches us,
// the request it came from was already verified against SLACK_SIGNING_SECRET (or the Vercel Connect
// verifier), and an unsigned request never gets this far.
//
// Trigger: reaction_added, reaction exactly "bug", the reactor is the owner, on a message. Guests
// get nothing (no report, no notice). reaction_removed and every other emoji are ignored.
//
// The notice is a DM to the owner with the new report id and a link back to the message they
// reacted to (owner request, 2026-12-10: "the bug report notice is dmed to me in slack with a link
// to the message i reacted to rather than in the thread"). The old in-thread line survives only as
// a fallback for when Slack refuses the DM.

import { ownerSlackId, slackAuth } from "./owner.js";
import { db as open } from "./db.js";
import { submitReport } from "./reports.js";

export const BUG_REACTION = "bug";

// Slack's reaction_added payload, narrowed to the fields that matter. Everything else passes through
// untouched.
export type ReactedMessage = { channelId: string; ts: string };

/** The message a :bug: reaction points at, or null when this event shouldn't file anything. */
export function bugReactionTarget(event: Record<string, unknown>, ownerId: string | undefined = ownerSlackId): ReactedMessage | null {
  if (event.type !== "reaction_added") return null;
  if (event.reaction !== BUG_REACTION) return null;
  if (!ownerId || event.user !== ownerId) return null;
  const item = event.item as { type?: unknown; channel?: unknown; ts?: unknown } | undefined;
  if (!item || item.type !== "message") return null;
  if (typeof item.channel !== "string" || typeof item.ts !== "string") return null;
  return { channelId: item.channel, ts: item.ts };
}

/** The report title's cap, ellipsis included. The stored title never grows past what it already was. */
export const TITLE_LIMIT = 80;

const ELLIPSIS = "…";

// Punctuation that leaves a phrase hanging when a cut lands right after it.
const TRAILING_PUNCTUATION = /[,;:\-–—]+$/;

// Words that make a title read unfinished when they're the last thing in it.
const DANGLING_WORDS = new Set([
  "a", "an", "and", "but", "of", "or", "the", "to", "that", "which", "with",
  "as", "at", "by", "for", "from", "in", "into", "is", "it", "on", "so", "than", "then",
]);

function lastSpace(input: string): number {
  return Math.max(input.lastIndexOf(" "), input.lastIndexOf("\t"));
}

/** Strips what a cut left dangling: extra spaces, a duplicated ellipsis, punctuation, a last word
 *  like "and" or "the". Runs until nothing changes, so "…, and" can't leave an "or" behind. */
function tidyEnd(input: string): string {
  let cut = input.trimEnd();
  for (;;) {
    const before = cut;
    cut = cut.replace(/(?:\.\.\.|…)+$/, "").trimEnd();
    cut = cut.replace(TRAILING_PUNCTUATION, "").trimEnd();
    const space = lastSpace(cut);
    if (space > 0 && DANGLING_WORDS.has(cut.slice(space + 1).toLowerCase())) cut = cut.slice(0, space).trimEnd();
    if (cut === before) return cut;
  }
}

/**
 * Cuts text to at most `limit` characters including the trailing ellipsis, at a word boundary, then
 * tidies the end so the title reads like a phrase instead of stopping mid-word on "and…". A single
 * word longer than the limit (a URL, a hash) is the one case where a mid-word cut is unavoidable.
 */
function clipToWords(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const room = limit - ELLIPSIS.length;
  const head = text.slice(0, room);
  const space = lastSpace(head);
  const cut = space > 0 ? tidyEnd(head.slice(0, space)) : "";
  // Nothing left to keep means no boundary to cut at: take the hard cut rather than return "…".
  if (!cut) return `${head.trimEnd()}${ELLIPSIS}`;
  return `${cut}${ELLIPSIS}`;
}

/** One line of the message, at most 80 characters, cut at a word boundary. Falls back when there's
 *  no text to read. */
export function reportTitle(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return "a Slack message with no text";
  return clipToWords(line, TITLE_LIMIT);
}

/**
 * What the owner gets by DM: two or three short lines, so it reads and copies on a phone. The
 * report id, one line of the message, and the link back to it. `<#C…>` renders as the channel name.
 */
export function dmNotice(r: { reportId: string; channelId: string; ts: string; text: string; permalink?: string }): string {
  const line = r.text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  // The same word-boundary cut as the title, a bit longer: the DM's snippet should end on a word too.
  const snippet = line ? clipToWords(line, 120) : undefined;
  return [
    `:bug: filed as \`${r.reportId}\``,
    snippet ? `"${snippet}" in <#${r.channelId}>` : `a message in <#${r.channelId}>`,
    r.permalink ?? `no permalink (channel ${r.channelId}, ts ${r.ts})`,
  ].join("\n");
}

export type ReactedMessageContent = {
  channelId: string;
  ts: string;
  text: string;
  authorId?: string;
  authorName?: string;
  permalink?: string;
  threadTs?: string;
  threadRootText?: string;
};

/** The report body: what was said, who said it, and where to find it. */
export function reportDetails(m: ReactedMessageContent): string {
  const who = m.authorName ? `${m.authorName}${m.authorId ? ` <@${m.authorId}>` : ""}` : m.authorId ? `<@${m.authorId}>` : "someone";
  const lines = [
    "Filed from raygen's :bug: reaction on a Slack message.",
    "",
    `Message from ${who} in ${m.channelId}:`,
    m.text.trim() || "(no text: see the attachments in Slack)",
    "",
    ...(m.threadRootText
      ? [`Thread root: ${m.threadRootText.trim().split("\n")[0]?.slice(0, 300) ?? ""}`, ""]
      : []),
    ...(m.permalink ? [`Permalink: ${m.permalink}`] : ["Permalink: unavailable (chat.getPermalink failed)"]),
    `Channel: ${m.channelId}`,
    `Message ts: ${m.ts}`,
    ...(m.threadTs && m.threadTs !== m.ts ? [`Thread ts: ${m.threadTs}`] : []),
  ];
  // report_issue caps details at 8000 characters and the reports table is the long-term copy.
  return lines.join("\n").slice(0, 8000);
}

type SlackApi = { request: (operation: string, body: unknown) => Promise<unknown> };

type SlackMessagePayload = {
  ts?: string;
  text?: string;
  user?: string;
  username?: string;
  bot_profile?: { name?: string };
  thread_ts?: string;
};

async function call(slack: SlackApi, operation: string, body: unknown) {
  const response = (await slack.request(operation, body)) as { ok?: boolean; error?: string } & Record<string, unknown>;
  if (response?.ok !== true) throw new Error(`Slack ${operation} failed: ${response?.error ?? "unknown error"}`);
  return response;
}

/** The reacted message, plus the thread root's text when it's a reply. */
export async function readReactedMessage(slack: SlackApi, channelId: string, ts: string) {
  // A top-level message is in channel history; a thread reply is not, so try the reply first.
  let message: SlackMessagePayload | undefined;
  let threadTs: string | undefined;
  try {
    const history = (await call(slack, "conversations.history", { channel: channelId, latest: ts, inclusive: true, limit: 1 })) as {
      messages?: SlackMessagePayload[];
    };
    const candidate = history.messages?.find((m) => m.ts === ts);
    // A reply that was also broadcast to the channel shows up here with a thread_ts of its own.
    message = candidate;
    if (candidate?.thread_ts) threadTs = candidate.thread_ts;
  } catch {
    // No history access (a DM, or a channel the app can't read): fall through to replies.
  }
  if (!message) {
    try {
      const replies = (await call(slack, "conversations.replies", { channel: channelId, ts, latest: ts, inclusive: true, limit: 1 })) as {
        messages?: SlackMessagePayload[];
      };
      message = replies.messages?.find((m) => m.ts === ts);
      if (message?.thread_ts) threadTs = message.thread_ts;
    } catch {
      // Give up on the text; the report still says which message it was.
    }
  }
  // The root of the thread, for context: replies with no latest returns the parent first.
  let threadRootText: string | undefined;
  if (threadTs && threadTs !== ts) {
    try {
      const root = (await call(slack, "conversations.replies", { channel: channelId, ts: threadTs, limit: 1 })) as { messages?: SlackMessagePayload[] };
      threadRootText = root.messages?.find((m) => m.ts === threadTs)?.text ?? root.messages?.[0]?.text;
    } catch {
      // Context is nice to have, not worth failing the report over.
    }
  }
  return { message, threadTs, threadRootText };
}

async function authorName(slack: SlackApi, message: SlackMessagePayload | undefined) {
  const name = message?.username || message?.bot_profile?.name;
  if (name) return name;
  const userId = message?.user;
  if (!userId) return undefined;
  try {
    const data = (await call(slack, "users.info", { user: userId })) as {
      user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };
    };
    const profile = data.user?.profile ?? {};
    return profile.display_name || profile.real_name || data.user?.real_name || data.user?.name || userId;
  } catch {
    return undefined;
  }
}

async function permalink(slack: SlackApi, channelId: string, ts: string) {
  try {
    const data = (await call(slack, "chat.getPermalink", { channel: channelId, message_ts: ts })) as { permalink?: string };
    return data.permalink;
  } catch {
    return undefined;
  }
}

/** DMs the owner, opening the DM first so it works even if b has never written to them. Throws when
 * Slack refuses, so the caller can fall back instead of leaving the reaction silent. */
async function dmOwner(slack: SlackApi, ownerId: string, markdown: string) {
  const opened = (await call(slack, "conversations.open", { users: ownerId })) as { channel?: { id?: string } };
  const channel = opened.channel?.id;
  if (!channel) throw new Error("Slack conversations.open returned no DM channel");
  await call(slack, "chat.postMessage", { channel, text: markdown, unfurl_links: false, unfurl_media: false });
}

// One row per reacted message, so a Slack redelivery (or me reacting twice) files once.
const db = () =>
  open(
    "bug-reaction",
    `create table if not exists b_bug_reaction (
      key text primary key,
      channel_id text not null,
      message_ts text not null,
      report_id text,
      created_at timestamptz not null default now()
    );`,
  );

/** Claims the message for this reaction. False means it was already filed (or is filing now). */
export async function claimReaction(channelId: string, ts: string): Promise<boolean> {
  const key = `${channelId}:${ts}`;
  const result = await (await db()).query(
    `insert into b_bug_reaction (key, channel_id, message_ts) values ($1, $2, $3) on conflict (key) do nothing returning key`,
    [key, channelId, ts],
  );
  return result.rowCount === 1;
}

/** Records which report the message became, or gives the claim back so a retry can file it. */
export async function finishReaction(channelId: string, ts: string, reportId: string | null) {
  const key = `${channelId}:${ts}`;
  if (reportId) await (await db()).query(`update b_bug_reaction set report_id = $2 where key = $1`, [key, reportId]);
  else await (await db()).query(`delete from b_bug_reaction where key = $1`, [key]);
}

export type BugReactionResult =
  | { status: "ignored"; reason: string }
  | { status: "duplicate"; reportId?: string }
  | { status: "filed"; reportId: string };

/**
 * Files the report and DMs the owner the notice. `claim`/`file` are injectable so the filter and
 * dedupe can be tested without Postgres or the issue webhook.
 */
export async function handleBugReaction(input: {
  event: Record<string, unknown>;
  slack: SlackApi;
  ownerId?: string;
  claim?: (channelId: string, ts: string) => Promise<boolean>;
  finish?: (channelId: string, ts: string, reportId: string | null) => Promise<void>;
  file?: typeof submitReport;
}): Promise<BugReactionResult> {
  const owner = input.ownerId ?? ownerSlackId;
  const target = bugReactionTarget(input.event, owner);
  if (!target || !owner) return { status: "ignored", reason: "not the owner reacting with :bug: on a message" };

  const claim = input.claim ?? claimReaction;
  const finish = input.finish ?? finishReaction;
  const file = input.file ?? submitReport;

  if (!(await claim(target.channelId, target.ts))) return { status: "duplicate" };

  let reportId: string;
  let text = "";
  let link: string | undefined;
  try {
    const { message, threadTs, threadRootText } = await readReactedMessage(input.slack, target.channelId, target.ts);
    const content = {
      channelId: target.channelId,
      ts: target.ts,
      text: message?.text ?? "",
      authorId: message?.user,
      authorName: await authorName(input.slack, message),
      permalink: await permalink(input.slack, target.channelId, target.ts),
      threadTs,
      threadRootText,
    };
    text = content.text;
    link = content.permalink;
    reportId = await file({
      kind: "bug",
      title: reportTitle(content.text),
      details: reportDetails(content),
      // No session: the reaction isn't a conversation turn. Status updates about it go to the owner.
      sessionId: null,
      auth: slackAuth(owner),
      idempotencyKey: `bug-reaction:${target.channelId}:${target.ts}`,
      where: { channelId: target.channelId, threadTs: threadTs ?? target.ts, source: "slack :bug: reaction" },
    });
  } catch (error) {
    // Not filed, so let go of the claim: a later reaction on the same message can try again.
    await finish(target.channelId, target.ts, null).catch(() => undefined);
    throw error;
  }

  await finish(target.channelId, target.ts, reportId);
  // The notice is a DM, inside the same claim guard as the filing above, so a second reaction on the
  // same message sends nothing. If the DM is refused, say so in the log and fall back to the old
  // in-thread line: a reaction should never do nothing at all.
  try {
    await dmOwner(input.slack, owner, dmNotice({ reportId, channelId: target.channelId, ts: target.ts, text, permalink: link }));
  } catch (error) {
    console.error(`bug-reaction: couldn't DM the notice for ${reportId}, falling back to the thread:`, error);
    try {
      await call(input.slack, "chat.postMessage", {
        channel: target.channelId,
        thread_ts: target.ts,
        text: `filed as ${reportId}`,
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch {
      // Both notices refused; the report is filed, which is what matters.
    }
  }
  return { status: "filed", reportId };
}
