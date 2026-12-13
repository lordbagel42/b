// Pure Slack link formatting: no network, no token, no writes. b kept printing bare channel IDs and
// bare timestamps at people ("card's in #C08T6CY7S10 now", a ts like 1796973139.817189), which are
// dead text in Slack. These helpers turn either one into something that clicks.
//
// Everything here is idempotent: a mention or a permalink in comes back as the same link out, so b
// can pass a link it already has through slack_link without getting a mangled one back.

/** The workspace b posts in. Permalinks are workspace-scoped even though the API never says so. */
export const WORKSPACE = "hackclub.slack.com";

// Slack IDs are all-caps letters and digits, 9 to 11 of them, and always hold at least one digit. The
// length and the digit are what keep a channel named "general" or "g2024" from reading as an ID.
const CHANNEL_ID = /^(?=[A-Z0-9]{9,11}$)(?=[A-Z0-9]*\d)[CGD][A-Z0-9]+$/;
const CHANNEL_MENTION = /^<#([CGD][A-Z0-9]+)(?:\|[^>]*)?>$/;
const USER_MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/;
const ARCHIVES = /\/archives\/([CGD][A-Z0-9]+)(?:\/p(\d{6,}))?/i;

/** True for a Slack channel, private channel, or DM ID such as C08T6CY7S10, G0ABCDEFG, D0456DEF. */
export function isChannelId(value: string): boolean {
  return CHANNEL_ID.test(value.trim().toUpperCase());
}

/** `<#C08T6CY7S10>`: Slack shows the channel's name and members can click it. */
export function channelMention(id: string): string {
  return `<#${id.trim().toUpperCase()}>`;
}

/** `<@U08R4KDL6UF>`: a person. The only honest way to point at a DM, which has no channel mention. */
export function userMention(id: string): string {
  return `<@${id.trim().toUpperCase()}>`;
}

/**
 * A ts in Slack's canonical `seconds.microseconds` form, or undefined when the input isn't a ts.
 * Takes `1796973139.817189`, a dotless `1796973139817189`, a permalink's `p1796973139817189`, or a
 * whole permalink URL. Never throws: a malformed value is just undefined.
 */
export function normalizeTs(value: string): string | undefined {
  let text = value.trim();
  const linked = text.match(ARCHIVES);
  if (linked?.[2]) text = linked[2];
  text = text.replace(/^p/i, "");
  if (/^\d{6,}\.\d{1,6}$/.test(text)) {
    const [seconds, micros] = text.split(".");
    return `${seconds}.${micros!.padEnd(6, "0")}`;
  }
  // Dotless, as a permalink writes it: the last six digits are the microseconds.
  if (/^\d{12,}$/.test(text)) return `${text.slice(0, -6)}.${text.slice(-6)}`;
  return undefined;
}

export type SlackRef =
  | { kind: "channel"; channel: string }
  | { kind: "message"; channel: string; ts: string }
  | { kind: "user"; user: string };

/**
 * What a channel ID, a channel mention, a user mention, or a pasted Slack link points at. A name or
 * a DM handle isn't a ref: that needs a lookup, which slack_link does. Returns undefined for anything
 * else, including junk.
 */
export function parseRef(value: string): SlackRef | undefined {
  const text = value.trim();
  const mention = text.match(CHANNEL_MENTION);
  if (mention) return { kind: "channel", channel: mention[1]!.toUpperCase() };
  const person = text.match(USER_MENTION);
  if (person) return { kind: "user", user: person[1]!.toUpperCase() };
  const link = text.match(ARCHIVES);
  if (link) {
    const channel = link[1]!.toUpperCase();
    const ts = link[2] ? normalizeTs(link[2]) : undefined;
    return ts ? { kind: "message", channel, ts } : { kind: "channel", channel };
  }
  if (isChannelId(text)) return { kind: "channel", channel: text.toUpperCase() };
  return undefined;
}

/** A channel's name without the leading #, lowercased, for matching against users.conversations. */
export function channelName(value: string): string {
  return value.trim().replace(/^#/, "").toLowerCase();
}

/**
 * The permalink that opens one message in Slack, or undefined when either part is malformed. Works for
 * DMs too: their links live under /archives/ with the D id, same as a channel.
 */
export function messagePermalink(channel: string, ts: string): string | undefined {
  const id = channel.trim().toUpperCase();
  const stamped = normalizeTs(ts);
  if (!isChannelId(id) || !stamped) return undefined;
  return `https://${WORKSPACE}/archives/${id}/p${stamped.replace(".", "")}`;
}
