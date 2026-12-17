// Every message b's Slack account posts has to end up in the conversation it landed in. eve records
// the reply a turn streams, and nothing else: a notice, a card, a send_message, a routine's output
// all go straight to Slack's API, so the person answers one and the next turn has no idea what it
// was answering (2026-12-13, raygen: "i want ALL messages your account sends included in your
// context"; report r_6814ea63ba). So each post lands here under its Slack ts, and the Slack channel
// hands the ones no turn has read yet back as `history` on the next inbound message in that
// conversation: real assistant turns, as if b had said them in a turn.
//
// Postgres, not memory: the post happens in one invocation and the reply arrives in another.
import { db } from "../db.js";
import { parseSlackThreadId } from "./slack-thread.js";

// How much of a post rides along: one long card shouldn't push the message being answered out of
// the model's view.
const MAX_TEXT = 1_500;
// The most unread posts one turn picks up. The ones it misses are still claimed by the turn after.
const MAX_MESSAGES = 6;

const SCHEMA = `create table if not exists b_slack_outbound (
  id bigserial primary key,
  channel_id text not null,
  thread_ts text not null default '',
  message_ts text not null,
  text text not null,
  source text not null default '',
  created_at timestamptz not null default now(),
  seen_at timestamptz,
  unique (channel_id, message_ts)
);
create index if not exists b_slack_outbound_unread on b_slack_outbound (channel_id, seen_at) where seen_at is null;`;

const store = () => db("slack-outbound", SCHEMA);

// No database, no record: a local run or a test has nowhere to keep it, and the send still counts.
const recording = () => Boolean(process.env.POSTGRES_URL);

/** A post that reached Slack: where it landed and the ts Slack gave it back. */
export type Posted = { threadId: string; ts: string; text: string; source?: string };
/** A post no turn has read yet, as the next turn in that conversation gets it. */
export type Unread = { ts: string; threadTs: string; text: string; source: string };
/** An entry in eve's session history, which the Slack channel accepts as `history`. */
export type PostedTurn = { id: string; role: "assistant"; text: string };

const TS = /^\d+\.\d+$/;

/** Keeps a post's text useful and bounded: trimmed, and clipped to what a turn can carry. */
export function postedText(text: string, source = ""): string {
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= MAX_TEXT) return clean;
  return `${clean.slice(0, MAX_TEXT)}\n[cut here: the rest of this ${source || "message"} was too long to keep]`;
}

/**
 * Remembers a post b's account made into a Slack conversation. Called after the send returns, with
 * the ts Slack handed back, so a send that never happened records nothing. Never throws: the
 * message is already in Slack, and failing the tool over bookkeeping would be a lie about the send.
 */
export async function rememberPost(posted: Posted): Promise<void> {
  const target = parseSlackThreadId(posted.threadId);
  if (!target || !TS.test(posted.ts)) return;
  if (!recording()) return;
  const source = posted.source ?? "";
  try {
    const text = postedText(posted.text, source);
    await (
      await store()
    ).query(
      `insert into b_slack_outbound (channel_id, thread_ts, message_ts, text, source) values ($1, $2, $3, $4, $5)
       on conflict (channel_id, message_ts) do update set text = excluded.text, source = excluded.source`,
      [target.channelId, target.threadTs, posted.ts, text, source],
    );
  } catch (error) {
    console.warn("slack outbound: couldn't record a post", { threadId: posted.threadId, ts: posted.ts, error });
  }
}

/** Rewrites a recorded post after b edited it, so the record says what Slack says. */
export async function revisePost(threadId: string, ts: string, text: string): Promise<void> {
  const target = parseSlackThreadId(threadId);
  if (!target || !TS.test(ts) || !recording()) return;
  try {
    await (
      await store()
    ).query(`update b_slack_outbound set text = $3 where channel_id = $1 and message_ts = $2`, [
      target.channelId,
      ts,
      postedText(text),
    ]);
  } catch (error) {
    console.warn("slack outbound: couldn't revise a post", { threadId, ts, error });
  }
}

/** Forgets a post b deleted, so the next turn doesn't read a message that isn't there. */
export async function forgetPost(threadId: string, ts: string): Promise<void> {
  const target = parseSlackThreadId(threadId);
  if (!target || !TS.test(ts) || !recording()) return;
  try {
    await (await store()).query(`delete from b_slack_outbound where channel_id = $1 and message_ts = $2`, [target.channelId, ts]);
  } catch (error) {
    console.warn("slack outbound: couldn't forget a post", { threadId, ts, error });
  }
}

/**
 * Claims the posts b's account made into this conversation that no turn has read yet, so they ride
 * along on this one: the thread the message came in (its root, or the message that is its root when
 * somebody replies under a message b posted top level), and for a DM the whole channel, since a DM
 * is one conversation however the reply is threaded. Claimed in the same statement that reads them,
 * with `skip locked` so two turns arriving together never both carry the same post.
 */
export async function takeUnread(input: { channelId: string; threadTs: string }): Promise<Unread[]> {
  if (!recording()) return [];
  const scoped = input.channelId.startsWith("D")
    ? { where: "true", args: [] as string[] }
    : input.threadTs
      ? { where: "(thread_ts = $2 or message_ts = $2)", args: [input.threadTs] }
      : { where: "thread_ts = ''", args: [] as string[] };
  const args: unknown[] = [input.channelId, ...scoped.args, MAX_MESSAGES];
  try {
    const result = await (
      await store()
    ).query(
      `update b_slack_outbound set seen_at = now()
        where id in (
          select id from b_slack_outbound
           where channel_id = $1 and seen_at is null and ${scoped.where}
           order by id desc limit $${args.length}
           for update skip locked
        )
        returning message_ts, thread_ts, text, source`,
      args,
    );
    return (result.rows as { message_ts: string; thread_ts: string; text: string; source: string }[])
      .map((row) => ({ ts: row.message_ts, threadTs: row.thread_ts, text: row.text, source: row.source }))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
  } catch (error) {
    console.warn("slack outbound: couldn't read unread posts", { channelId: input.channelId, error });
    return [];
  }
}

/**
 * What an inbound message in this conversation should carry from b's own posts: the unread ones as
 * `history` turns, and one line naming their Slack ts and thread as `context`. Null when b hasn't
 * posted here since the last turn, which is most messages.
 */
export async function unreadTurns(channelId: string, threadTs: string): Promise<{ history: PostedTurn[]; notice: string } | null> {
  const unread = await takeUnread({ channelId, threadTs });
  const history = postedTurns(unread);
  if (unread.length === 0) return null;
  return { history, notice: postedNotice(unread) };
}

/** The posts as assistant turns, in order, for the next inbound message's `history`. */
export function postedTurns(unread: Unread[]): PostedTurn[] {
  return unread
    .filter((post) => post.text.trim().length > 0)
    .map((post) => ({
      // eve takes ids that are already tool names: letters, digits, `_` and `-`.
      id: `slack-post-${post.ts.replace(".", "-")}`,
      role: "assistant" as const,
      text: post.text,
    }));
}

/**
 * One line of provenance next to those turns: the ts and thread the message got in Slack, who sent
 * it (b itself), and that it is b's own words, so a reply read against them makes sense.
 */
export function postedNotice(unread: Unread[]): string {
  const described = unread.map((post) => {
    const where = post.threadTs ? `in thread ${post.threadTs}` : "top level";
    return `slack ts ${post.ts} (${where}${post.source ? `, ${post.source}` : ""})`;
  });
  const one = unread.length === 1;
  return (
    `[your own Slack account posted ${one ? "this" : "these"} into this conversation earlier, and ${one ? "it is" : "they are"} ` +
    `recorded above as your own ${one ? "turn" : "turns"}: ${described.join("; ")}. ` +
    `Someone replying now may be answering ${one ? "it" : "one of them"}.]`
  );
}

/** A card element: the shapes show_card builds and toCard takes. */
type CardElement = { type?: string; props?: Record<string, unknown>; children?: readonly string[] };

const words = (value: unknown) => (typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value));

/**
 * What a card says in text, for the conversation's record: the words and labels in it, in reading
 * order, without the layout. A card is a message b posted, and the next turn needs to know what it
 * said, not how it looked. Tables keep their headers and first rows; charts keep their titles.
 */
export function cardText(spec: { root: string; elements: Record<string, CardElement> }, depth = 0, seen = new Set<string>()): string {
  const element = spec.elements[spec.root];
  if (!element || depth > 12 || seen.has(spec.root)) return "";
  seen.add(spec.root);
  const props = element.props ?? {};
  const children = (element.children ?? []).map((child) => cardText({ ...spec, root: child }, depth + 1, seen)).filter(Boolean);
  const text = words(props.content) || words(props.text) || words(props.value);
  switch (element.type) {
    case "Card":
      return [words(props.title), words(props.subtitle), ...children].filter(Boolean).join("\n");
    case "Table": {
      const headers = Array.isArray(props.headers) ? props.headers.map(words) : [];
      const rows = Array.isArray(props.rows) ? (props.rows as unknown[][]).slice(0, 3).map((row) => row.map(words).join(" | ")) : [];
      return [`table ${headers.join(" | ")}`, ...rows].join("\n").trim();
    }
    case "Chart": {
      const chart = (props.chart ?? {}) as { type?: string; series?: { name?: string }[]; segments?: { label?: string }[] };
      const names = (chart.series ?? []).map((series) => words(series.name) || "value").concat((chart.segments ?? []).map((segment) => words(segment.label)));
      return `chart ${words(props.title)}${chart.type ? ` (${chart.type})` : ""}${names.length ? `: ${names.join(", ")}` : ""}`.trim();
    }
    case "Field":
      return `${words(props.label)}: ${words(props.value)}`.trim();
    case "Fields": {
      const items = Array.isArray(props.items) ? (props.items as { label?: unknown; value?: unknown }[]) : [];
      return [...items.map((item) => `${words(item.label)}: ${words(item.value)}`.trim()), ...children].filter(Boolean).join("\n");
    }
    case "Button":
      return `[button: ${words(props.label)}]`;
    case "LinkButton":
      return `[link: ${words(props.label)} ${words(props.url)}]`.trim();
    case "Image":
      return `[image: ${words(props.alt)}]`.trim();
    case "Divider":
      return "";
    default:
      return [text, ...children].filter(Boolean).join("\n");
  }
}
