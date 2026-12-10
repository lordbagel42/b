// Read-only Slack Web API calls for the owner's slack_* read tools. Same token path as
// slack_profile: the Slack channel's bot token from Vercel Connect, resolved per call.

type SlackResponse = {
  ok: boolean;
  error?: string;
  needed?: string;
  provided?: string;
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

export async function slackApi(method: string, params: Record<string, string | number | boolean | undefined>, signal?: AbortSignal) {
  const { connectSlackAdapter } = await import("@vercel/connect/chat");
  const { botToken } = connectSlackAdapter("slack/b");
  const token = typeof botToken === "function" ? await botToken() : botToken;

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") query.set(key, String(value));
  const response = await fetch(`https://slack.com/api/${method}?${query}`, { headers: { authorization: `Bearer ${token}` }, signal });
  if (!response.ok) throw new Error(`Slack ${method} failed: HTTP ${response.status}`);

  const data = (await response.json()) as SlackResponse;
  if (!data.ok) {
    const scope = data.needed ? ` (missing scope: ${data.needed}; app currently has: ${data.provided ?? "unknown"})` : "";
    throw new Error(`Slack ${method} failed: ${data.error ?? "unknown error"}${scope}`);
  }
  return data;
}

/** Display names for Slack user IDs, one users.info call per distinct ID. Unknown IDs map to undefined. */
export async function userNames(ids: Iterable<string>, signal?: AbortSignal) {
  const names = new Map<string, string | undefined>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      try {
        const { user } = (await slackApi("users.info", { user: id }, signal)) as {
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
  const names = await userNames(messages.flatMap((m) => (m.user ? [m.user] : [])), signal);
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
