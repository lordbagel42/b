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

import { ownerSlackId, slackAuth } from "../owner.js";
import { db as open } from "../db.js";
import { rememberPost } from "./slack-outbound.js";
import { submitReport } from "../reports.js";

export const BUG_REACTION = "bug";

// What details says where the message's text would be, when it had none. reportDetails writes it and
// the title backfill reads it back, so the two agree on the placeholder.
export const NO_TEXT = "(no text: see the attachments in Slack)";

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

/** The message's first line with something in it, trimmed, or undefined when there is none. */
function firstLine(text: string): string | undefined {
  return text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}

/**
 * The message's whole first line, trimmed, with no length limit and no ellipsis (owner request,
 * 2026-12-11: "i would rather just not see it get cut at all"). A long title reads better than a
 * clipped one, so nothing here ever cuts. Falls back when there's no text to read.
 */
export function reportTitle(text: string): string {
  return firstLine(text) ?? "a Slack message with no text";
}

/**
 * What the owner gets by DM: the report id, one line of the message, and the link back to it.
 * `<#C…>` renders as the channel name. The line is the whole first line, the same one the title
 * uses, because the owner doesn't want the message cut here either.
 */
export function dmNotice(r: { reportId: string; channelId: string; ts: string; text: string; permalink?: string }): string {
  const snippet = firstLine(r.text);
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
    m.text.trim() || NO_TEXT,
    "",
    ...(m.threadRootText ? [`Thread root: ${m.threadRootText.trim().split("\n")[0]?.slice(0, 300) ?? ""}`, ""] : []),
    ...(m.permalink ? [`Permalink: ${m.permalink}`] : ["Permalink: unavailable (chat.getPermalink failed)"]),
    `Channel: ${m.channelId}`,
    `Message ts: ${m.ts}`,
    ...(m.threadTs && m.threadTs !== m.ts ? [`Thread ts: ${m.threadTs}`] : []),
  ];
  // report_issue caps details at 8000 characters and the reports table is the long-term copy.
  return lines.join("\n").slice(0, 8000);
}

export type SlackApi = { request: (operation: string, body: unknown) => Promise<unknown> };

export type SlackMessagePayload = {
  ts?: string;
  text?: string;
  user?: string;
  username?: string;
  bot_profile?: { name?: string };
  thread_ts?: string;
  reply_count?: number;
};

export async function call(slack: SlackApi, operation: string, body: unknown) {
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
      const root = (await call(slack, "conversations.replies", { channel: channelId, ts: threadTs, limit: 1 })) as {
        messages?: SlackMessagePayload[];
      };
      threadRootText = root.messages?.find((m) => m.ts === threadTs)?.text ?? root.messages?.[0]?.text;
    } catch {
      // Context is nice to have, not worth failing the report over.
    }
  }
  return { message, threadTs, threadRootText };
}

/** The owner's Slack account as a reader, or undefined before they sign in (lib/slack/slack-user.ts). */
export async function ownerReader(): Promise<SlackApi | undefined> {
  const { ownerSlackToken, slackApiWithToken } = await import("./slack-user.js");
  const token = await ownerSlackToken();
  return token ? slackApiWithToken(token) : undefined;
}

/**
 * readReactedMessage as b's bot, then as the owner when the bot can't see the message: the owner's
 * reactions reach b from every conversation they're in, including channels b was never added to.
 * `reader` is whichever account read it, for the follow-up reads in the same conversation.
 */
export async function readAsBotOrOwner(
  slack: SlackApi,
  channelId: string,
  ts: string,
  owner: () => Promise<SlackApi | undefined> = ownerReader,
) {
  const asBot = await readReactedMessage(slack, channelId, ts);
  if (asBot.message) return { ...asBot, reader: slack };
  const asOwner = await owner();
  if (!asOwner) return { ...asBot, reader: slack };
  const read = await readReactedMessage(asOwner, channelId, ts);
  return read.message ? { ...read, reader: asOwner } : { ...asBot, reader: slack };
}

export async function authorName(slack: SlackApi, message: SlackMessagePayload | undefined) {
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

export async function permalink(slack: SlackApi, channelId: string, ts: string) {
  try {
    const data = (await call(slack, "chat.getPermalink", { channel: channelId, message_ts: ts })) as { permalink?: string };
    return data.permalink;
  } catch {
    return undefined;
  }
}

/** DMs the owner, opening the DM first so it works even if b has never written to them. Returns the
 * DM channel and the notice's ts. Throws when Slack refuses, so the caller can fall back instead of
 * leaving the reaction silent. */
async function dmOwner(slack: SlackApi, ownerId: string, markdown: string) {
  const opened = (await call(slack, "conversations.open", { users: ownerId })) as { channel?: { id?: string } };
  const channel = opened.channel?.id;
  if (!channel) throw new Error("Slack conversations.open returned no DM channel");
  const posted = (await call(slack, "chat.postMessage", { channel, text: markdown, unfurl_links: false, unfurl_media: false })) as {
    ts?: string;
  };
  return { channel, ts: posted.ts };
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
  const result = await (
    await db()
  ).query(
    `insert into b_bug_reaction (key, channel_id, message_ts) values ($1, $2, $3)
      on conflict (key) do update set created_at=now()
      where b_bug_reaction.report_id is null and b_bug_reaction.created_at < now()-interval '10 minutes' returning key`,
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
  { status: "ignored"; reason: string } | { status: "duplicate"; reportId?: string } | { status: "filed"; reportId: string };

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
  owner?: () => Promise<SlackApi | undefined>;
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
    const { message, threadTs, threadRootText, reader } = await readAsBotOrOwner(input.slack, target.channelId, target.ts, input.owner);
    const content = {
      channelId: target.channelId,
      ts: target.ts,
      text: message?.text ?? "",
      authorId: message?.user,
      authorName: await authorName(input.slack, message),
      permalink: await permalink(reader, target.channelId, target.ts),
      threadTs,
      threadRootText,
    };
    text = content.text;
    link = content.permalink;
    // Local mode hands the report back to b instead of the webhook; the notice below is the same
    // either way, it only needs the id.
    const filed = await file({
      kind: "bug",
      title: reportTitle(content.text),
      details: reportDetails(content),
      // No session: the reaction isn't a conversation turn. Status updates about it go to the owner.
      sessionId: null,
      auth: slackAuth(owner),
      reactionFromOwner: message?.user === owner,
      idempotencyKey: `bug-reaction:${target.channelId}:${target.ts}`,
      where: { channelId: target.channelId, threadTs: threadTs ?? target.ts, source: "slack :bug: reaction" },
    });
    reportId = filed.id;
  } catch (error) {
    // Not filed, so let go of the claim: a later reaction on the same message can try again.
    await finish(target.channelId, target.ts, null).catch(() => undefined);
    throw error;
  }

  await finish(target.channelId, target.ts, reportId);
  // The notice is a DM, inside the same claim guard as the filing above, so a second reaction on the
  // same message sends nothing. If the DM is refused, say so in the log and fall back to the old
  // in-thread line: a reaction should never do nothing at all.
  const notice = dmNotice({ reportId, channelId: target.channelId, ts: target.ts, text, permalink: link });
  try {
    const dm = await dmOwner(input.slack, owner, notice);
    // The notice is a message b sent outside any turn, so it goes into that DM's own record: this is
    // the one raygen replies to, and without it the next turn had no idea what they were answering
    // (report r_6814ea63ba, lib/slack/slack-outbound.ts).
    if (dm.ts) await rememberPost({ threadId: `slack:${dm.channel}:`, ts: dm.ts, text: notice, source: "the bug report notice" });
  } catch (error) {
    console.error(`bug-reaction: couldn't DM the notice for ${reportId}, falling back to the thread:`, error);
    try {
      const fallback = `filed as ${reportId}`;
      const posted = (await call(input.slack, "chat.postMessage", {
        channel: target.channelId,
        thread_ts: target.ts,
        text: fallback,
        unfurl_links: false,
        unfurl_media: false,
      })) as { ts?: string };
      if (posted.ts) {
        await rememberPost({
          threadId: `slack:${target.channelId}:${target.ts}`,
          ts: posted.ts,
          text: fallback,
          source: "the bug report notice",
        });
      }
    } catch {
      // Both notices refused; the report is filed, which is what matters.
    }
  }
  return { status: "filed", reportId };
}
