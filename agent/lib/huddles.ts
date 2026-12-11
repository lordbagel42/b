// Slack huddles are a user feature. No bot token can join one: a huddle is an Amazon Chime meeting
// that Slack only hands out through its own user-session API (the undocumented rooms.* family a
// Slack client calls), so these tools need a user token (SLACK_USER_TOKEN) and, in practice, the
// browser session cookie that goes with it (SLACK_USER_COOKIE, the "d" cookie). Missing either one
// is reported, never thrown: huddles being unconfigured must not touch anything else b does.
//
// What this module does: check whether the account may join (rooms.canJoinHuddle), allocate the
// huddle's meeting (rooms.join), read the account's own huddle state (users.profile.get), and end a
// session (rooms.leave). What it does NOT do is connect audio, and audio is what actually puts a
// person in a huddle: Slack only lists a participant once their media connects to the Chime meeting.
// So an allocated session does not make b audible or visible in a huddle. README, "Slack huddles",
// has what is wired and what is left (the Chime media bridge needs a long-lived host, not a
// serverless function).
//
// rooms.* are undocumented, so they are called on the workspace host, learned from auth.test unless
// SLACK_USER_API_BASE names one.

type SlackResponse = {
  ok?: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  [key: string]: unknown;
};

export type HuddleConfig = { token: string; cookie?: string; apiBase?: string };

export type ConfigResult = { configured: true; config: HuddleConfig } | { configured: false; error: string };

// Kept in one place so the tools' messages and the README say the same thing.
export const NOT_CONFIGURED =
  "Huddles aren't set up: they need a Slack user account, and SLACK_USER_TOKEN isn't set. " +
  "Ask your owner for the user token of the account that should join huddles (and its SLACK_USER_COOKIE if they have one).";

export function huddleConfig(): ConfigResult {
  const token = (process.env.SLACK_USER_TOKEN ?? "").trim();
  if (!token) return { configured: false, error: NOT_CONFIGURED };
  const cookie = (process.env.SLACK_USER_COOKIE ?? "").trim();
  const apiBase = (process.env.SLACK_USER_API_BASE ?? "").trim().replace(/\/+$/, "");
  return { configured: true, config: { token, ...(cookie ? { cookie } : {}), ...(apiBase ? { apiBase } : {}) } };
}

/** A channel ID from a channel ID, a #channel mention, a message permalink, or a huddle link. */
export function parseHuddleTarget(input: string): { channel: string } | { error: string } {
  const text = input.trim();
  if (!text) return { error: 'Name the channel: a channel ID like C0123ABCD, #channel, or a Slack link.' };
  const mention = text.match(/^<#([CG][A-Z0-9]{2,})(?:\|[^>]*)?>$/);
  if (mention) return { channel: mention[1]! };
  if (/^[CG][A-Z0-9]{2,}$/.test(text)) return { channel: text };
  if (!/^https?:\/\//i.test(text)) {
    return { error: `"${input}" isn't a channel ID or a Slack link. Use a channel ID like C0123ABCD, #channel, or a permalink.` };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: `"${input}" isn't a valid link.` };
  }
  if (!/(^|\.)slack\.com$/i.test(url.hostname)) return { error: `That link isn't a Slack link, so there's no huddle to join.` };
  // /archives/C0123ABCD/p169… and /huddle/T0123/C0123ABCD both carry the channel as a path segment.
  for (const segment of url.pathname.split("/")) {
    if (/^[CG][A-Z0-9]{2,}$/.test(segment)) return { channel: segment };
  }
  return { error: `That Slack link doesn't name a channel, so there's no huddle to join.` };
}

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function post<T>(
  config: HuddleConfig,
  base: string,
  method: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    authorization: `Bearer ${config.token}`,
  };
  if (config.cookie) headers.cookie = `d=${config.cookie}`;
  let response: Response;
  try {
    response = await fetch(`${base}/api/${method}`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ token: config.token, ...params }),
      signal,
    });
  } catch (e) {
    return { ok: false, error: `${method} didn't reach Slack: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!response.ok) return { ok: false, error: `${method} failed: HTTP ${response.status}` };
  let data: SlackResponse;
  try {
    data = (await response.json()) as SlackResponse;
  } catch {
    return { ok: false, error: `${method} didn't return JSON.` };
  }
  if (data.ok === false) {
    const scope = data.needed ? ` (missing scope: ${data.needed}; the token has: ${data.provided ?? "unknown"})` : "";
    return { ok: false, error: `${method} failed: ${data.error ?? "unknown error"}${scope}` };
  }
  return { ok: true, data: data as T };
}

export type Identity = { userId: string; base: string };

// auth.test once per token: it names the account (for status and messages) and its workspace host
// (where the undocumented rooms.* calls live). SLACK_USER_API_BASE overrides the host.
const identities = new Map<string, Identity>();

export async function huddleIdentity(
  config: HuddleConfig,
  signal?: AbortSignal,
): Promise<{ ok: true; identity: Identity } | { ok: false; error: string }> {
  const cached = identities.get(config.token);
  if (cached) return { ok: true, identity: cached };
  const base = config.apiBase ?? "https://slack.com";
  const auth = await post<{ user_id?: string; url?: string }>(config, base, "auth.test", {}, signal);
  if (!auth.ok) return { ok: false, error: `The huddle user token doesn't work: ${auth.error}` };
  const host = auth.data.url ? new URL(auth.data.url).host : "slack.com";
  const identity: Identity = { userId: auth.data.user_id ?? "", base: config.apiBase ?? `https://${host}` };
  // A host we couldn't derive would make every later call fail for no reason, so don't cache it.
  if (identity.userId) identities.set(config.token, identity);
  return { ok: true, identity };
}

export type HuddleSession = {
  channel: string;
  callId: string;
  threadTs?: string;
  meetingId?: string;
  mediaRegion?: string;
  attendeeId?: string;
  /** The Chime attendee token. A secret: it never goes into a tool result. */
  joinToken?: string;
  participants: string[];
  since: number;
  audioConnected: boolean;
};

// Slack session state for huddles b allocated. Serverless instances come and go, so this is a
// best-effort local view; huddleState() is the truth Slack itself reports.
const sessions = new Map<string, HuddleSession>();

export const huddleSessions = () => [...sessions.values()];

/** Test hook: forget what this instance thinks it allocated. */
export function clearHuddleSessions() {
  sessions.clear();
  identities.clear();
}

type JoinBody = {
  call?: {
    call_id?: string;
    free_willy?: {
      meeting?: { MeetingId?: string; MediaRegion?: string };
      attendee?: { AttendeeId?: string; JoinToken?: string };
    };
  };
  huddle?: {
    id?: string;
    channels?: string[];
    thread_root_ts?: string;
    huddle_link?: string;
    participants?: string[];
    has_ended?: boolean;
  };
};

export type Allocated = {
  ok: true;
  session: HuddleSession;
  huddleLink?: string;
  account: string;
};

/**
 * Allocate the huddle's meeting for the account. This is the call a Slack client makes when someone
 * clicks join, up to the point where audio would connect: the meeting and attendee credentials come
 * back, but nobody is in the huddle until media joins them.
 */
export async function allocateHuddle(
  channel: string,
  config: HuddleConfig,
  signal?: AbortSignal,
): Promise<Allocated | { ok: false; error: string }> {
  const resolved = await huddleIdentity(config, signal);
  if (!resolved.ok) return resolved;
  const { identity } = resolved;

  const can = await post<{ can_join_huddle?: unknown; allowed?: unknown }>(
    config,
    identity.base,
    "rooms.canJoinHuddle",
    { channel_id: channel, regions: "" },
    signal,
  );
  if (!can.ok) {
    return { ok: false, error: `Slack won't let this account join a huddle in ${channel}: ${can.error}. The account has to be a member of the channel.` };
  }
  // Slack has answered this with a bare ok before; only refuse on an explicit "no".
  if (can.data.can_join_huddle === false || can.data.allowed === false) {
    return { ok: false, error: `Slack says this account can't join a huddle in ${channel}. The account has to be a member of the channel.` };
  }

  const joined = await post<JoinBody>(
    config,
    identity.base,
    "rooms.join",
    { channel_id: channel, regions: "", multidevice: "true" },
    signal,
  );
  if (!joined.ok) return { ok: false, error: `Slack wouldn't open a huddle in ${channel}: ${joined.error}` };

  const { call, huddle } = joined.data;
  if (!call?.free_willy) {
    return {
      ok: false,
      error: "Slack answered with a call that isn't backed by a Chime meeting (a legacy huddle), which this can't join.",
    };
  }
  const callId = call.call_id ?? huddle?.id ?? "";
  if (!callId) return { ok: false, error: "Slack opened the huddle but didn't name its call, so it can't be tracked or left." };

  const session: HuddleSession = {
    channel,
    callId,
    ...(huddle?.thread_root_ts ? { threadTs: huddle.thread_root_ts } : {}),
    ...(call.free_willy.meeting?.MeetingId ? { meetingId: call.free_willy.meeting.MeetingId } : {}),
    ...(call.free_willy.meeting?.MediaRegion ? { mediaRegion: call.free_willy.meeting.MediaRegion } : {}),
    ...(call.free_willy.attendee?.AttendeeId ? { attendeeId: call.free_willy.attendee.AttendeeId } : {}),
    ...(call.free_willy.attendee?.JoinToken ? { joinToken: call.free_willy.attendee.JoinToken } : {}),
    participants: huddle?.participants ?? [],
    since: Date.now(),
    audioConnected: false,
  };
  sessions.set(channel, session);
  return { ok: true, session, ...(huddle?.huddle_link ? { huddleLink: huddle.huddle_link } : {}), account: identity.userId };
}

export type HuddleState = {
  ok: true;
  account: string;
  state: string;
  inHuddle: boolean;
  channel: string | null;
};

/** What Slack itself says about the account's huddle state, plus the user it belongs to. */
export async function huddleState(
  config: HuddleConfig,
  signal?: AbortSignal,
): Promise<HuddleState | { ok: false; error: string }> {
  const resolved = await huddleIdentity(config, signal);
  if (!resolved.ok) return resolved;
  const profile = await post<{ profile?: { huddle_state?: string; huddle_state_channel_id?: string } }>(
    config,
    resolved.identity.base,
    "users.profile.get",
    {},
    signal,
  );
  if (!profile.ok) return { ok: false, error: `Couldn't read the account's profile: ${profile.error}` };
  const state = profile.data.profile?.huddle_state ?? "unknown";
  return {
    ok: true,
    account: resolved.identity.userId,
    state,
    inHuddle: state === "in_a_huddle",
    channel: profile.data.profile?.huddle_state_channel_id ?? null,
  };
}

// Slack only registers a leave from inside a real media session, so a session that never had audio
// comes back as one of these. They mean "there was nothing of b's to end", not "something broke".
const BENIGN_LEAVE_ERRORS = new Set(["invalid_arguments", "channel_not_found", "room_not_found", "invalid_channel_id", "attendee_not_found"]);

export type Left = { ok: true; left: boolean; note?: string } | { ok: false; error: string };

export async function leaveHuddle(channel: string, config: HuddleConfig, signal?: AbortSignal): Promise<Left> {
  const resolved = await huddleIdentity(config, signal);
  if (!resolved.ok) return resolved;
  const session = sessions.get(channel);
  const left = await post<Record<string, unknown>>(
    config,
    resolved.identity.base,
    "rooms.leave",
    {
      channel_id: channel,
      ...(session ? { call_id: session.callId } : {}),
      ...(session?.attendeeId ? { attendee_id: session.attendeeId } : {}),
      reason: "b left the huddle",
    },
    signal,
  );
  if (left.ok) {
    sessions.delete(channel);
    return { ok: true, left: true };
  }
  const failure = left.error.replace(/^rooms\.leave failed: /, "");
  if (BENIGN_LEAVE_ERRORS.has(failure)) {
    sessions.delete(channel);
    return {
      ok: true,
      left: false,
      note: `Slack had no live huddle session for this account to end (${failure}): nothing to leave. Slack only counts a leave from inside a connected audio session.`,
    };
  }
  return { ok: false, error: `Slack wouldn't end the huddle: ${left.error}` };
}
