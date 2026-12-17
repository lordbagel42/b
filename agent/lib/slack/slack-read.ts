// Read-only Slack Web API calls for the slack_* read tools, on b's bot token (lib/slack/slack-api.ts).
import { slackApi } from "./slack-api.js";

type SlackResponse = {
  response_metadata?: { next_cursor?: string };
  [key: string]: unknown;
};

export type SlackMessage = {
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  reactions?: { name: string; count: number }[];
  files?: { name?: string; title?: string }[];
};

/** A Slack read on b's bot token. Blank and undefined parameters are left out, so tools can pass their inputs straight through. */
export async function slackRead(method: string, params: Record<string, string | number | boolean | undefined>, signal?: AbortSignal) {
  const body = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== ""));
  return slackApi<SlackResponse>(method, body, { signal });
}

/** Display names for Slack user IDs, one users.info call per distinct ID. Unknown IDs map to undefined. */
export async function userNames(ids: Iterable<string>, signal?: AbortSignal) {
  const names = new Map<string, string | undefined>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      try {
        const { user } = (await slackRead("users.info", { user: id }, signal)) as {
          user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };
        };
        names.set(id, user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name);
      } catch {
        names.set(id, undefined);
      }
    }),
  );
  return names;
}

/** Messages in the shape the tools return, with each author's display name resolved. */
export async function formatMessages(messages: SlackMessage[], signal?: AbortSignal) {
  const names = await userNames(
    messages.flatMap((m) => (m.user ? [m.user] : [])),
    signal,
  );
  return messages.map((m) => ({
    ts: m.ts,
    user: m.user ?? m.bot_id,
    userName: (m.user && names.get(m.user)) || m.bot_profile?.name || m.username,
    text: m.text ?? "",
    threadTs: m.thread_ts,
    replyCount: m.reply_count,
    reactions: m.reactions?.map((r) => ({ name: r.name, count: r.count })),
    files: m.files?.map((f) => f.title || f.name).filter(Boolean),
  }));
}

export const nextCursor = (data: SlackResponse) => data.response_metadata?.next_cursor || undefined;

// https://team.slack.com/archives/C123/p1733800000000100?thread_ts=1733790000.000200 — the thread_ts
// query, when present, names the thread; otherwise the linked message is the root (or a lone message).
export function parsePermalink(link: string) {
  const match = link.match(/\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/);
  if (!match) return undefined;
  const threadTs = link.match(/[?&]thread_ts=(\d+\.\d+)/)?.[1];
  return { channel: match[1]!, ts: threadTs ?? `${match[2]}.${match[3]}` };
}
