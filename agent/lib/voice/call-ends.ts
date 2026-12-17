// Phone calls that have gone quiet, so b can keep what it promised on them (see channels/voice.ts).
import type { Caller } from "../caller.js";
import { db as open } from "../db.js";
import { pbx, type Call } from "./pbx.js";
import { textOf, turnStart } from "../said.js";

const db = () =>
  open("call-ends", `create table if not exists b_call_end (session_id text primary key, handled_at timestamptz not null default now());`);

/** Voice conversations whose last line is 3 to 60 minutes old and that haven't been woken yet. */
export async function endedCalls(): Promise<string[]> {
  const pool = await db();
  const r = await pool.query(
    `select t.session_id from b_transcript t
     where t.app = 'voice' and t.created_at > now() - interval '2 hours'
       and not exists (select 1 from b_call_end e where e.session_id = t.session_id)
     group by t.session_id
     having max(t.created_at) between now() - interval '60 minutes' and now() - interval '3 minutes'
     limit 5`,
  );
  return r.rows.map((row) => row.session_id as string);
}

/** Claims a call; false when another sweep already did. */
export async function markHandled(sessionId: string) {
  const r = await (await db()).query(`insert into b_call_end (session_id) values ($1) on conflict do nothing`, [sessionId]);
  return (r.rowCount ?? 0) > 0;
}

// How many times one sweep tries to deliver a wake-up before giving up on it (and logging it).
// The call is already claimed (markHandled / woken_at), so this cap is what bounds the retries:
// a wake-up is never attempted again by a later sweep, and never more than this many times here.
export const WAKE_ATTEMPTS = 3;

/**
 * Delivers one wake-up turn into a session, retrying a failed delivery in place up to
 * `attempts` times. Every failed attempt is logged with the session id; returns true only
 * when a delivery was accepted, so the caller can report (and stop) accurately.
 */
export async function wakeSession(
  sessionId: string,
  deliver: () => Promise<void>,
  opts: {
    label?: string;
    attempts?: number;
    log?: (label: string, sessionId: string, error: unknown) => void;
  } = {},
): Promise<boolean> {
  const attempts = Math.max(1, opts.attempts ?? WAKE_ATTEMPTS);
  const log = opts.log ?? ((label, id, error) => console.error(label, id, error));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await deliver();
      return true;
    } catch (error) {
      log(opts.label ?? "wake-up failed", sessionId, error);
    }
  }
  return false;
}

export type HistoryEntry = { role: "user" | "assistant"; text: string };

/** Transcript lines as eve history entries: user/assistant text turns, consecutive same-role lines merged. */
export function historyFromLines(lines: readonly { role: string; text: string }[]): HistoryEntry[] {
  const history: HistoryEntry[] = [];
  for (const line of lines) {
    if (line.role !== "user" && line.role !== "assistant") continue;
    const text = line.text.trim();
    if (!text) continue;
    const last = history.at(-1);
    if (last?.role === line.role) last.text = `${last.text}\n${text}`;
    else history.push({ role: line.role, text });
  }
  return history;
}

/**
 * The newest lines of a session from b_transcript, oldest first, as eve `history` entries.
 * A fresh session started at the old session's address (see channels/voice.ts) begins with no
 * eve history of its own; these lines are what carry the ended conversation into it, promises
 * included. Bounded to the newest `limit` lines.
 */
export async function sessionHistory(sessionId: string, limit = 40): Promise<HistoryEntry[]> {
  const r = await (
    await db()
  ).query(`select role, text from b_transcript where session_id = $1 order by id desc limit $2`, [sessionId, limit]);
  return historyFromLines(r.rows.reverse());
}

/** The turn b gets after a call ends; `how` says how it ended, else that it went quiet. */
export function callEnded(how?: string) {
  return [
    `[The voice conversation above (a phone call, or the speaker in their room) has ended. ${how ?? "Nothing has been said on it for a few minutes"}. Nobody hears what you write in this turn.]`,
    "If you told your owner during it that you'd text them, send details, or do something afterwards, do it now:",
    'text them with send_message (channel "imessage", to ""), and start any work you promised.',
    "If nothing was left open, do nothing and reply with just: nothing open.",
  ].join("\n");
}

export const UNSENT_PROMISE_MARKER = "[Your last reply promised a message";

// The reply b gives a wake-up that turns out to have nothing to do. Channels drop it instead of
// posting it, since to the person it reads as a non sequitur.
export const NOTHING_OPEN = /^\s*nothing open[.!]?\s*$/i;

// Turns that ended promising a message ("texting you on WhatsApp now") without sending one.
const promises = () =>
  open(
    "unsent-promises",
    `create table if not exists b_unsent_promise (operation_id text primary key, session_id text not null, auth jsonb, said text not null,
       created_at timestamptz not null default now(), woken_at timestamptz);`,
  );

export async function flagUnsentPromise(p: { operationId: string; sessionId: string; auth: unknown; said: string }) {
  await (
    await promises()
  ).query(`insert into b_unsent_promise (operation_id, session_id, auth, said) values ($1, $2, $3, $4) on conflict do nothing`, [
    p.operationId,
    p.sessionId,
    JSON.stringify(p.auth ?? null),
    p.said.slice(0, 500),
  ]);
}

type Message = { role: string; content: unknown; metadata?: Record<string, unknown> };

// "Texting you on WhatsApp now", "moving this to iMessage", "I'll send it": a message b says it's sending.
const PROMISES_A_MESSAGE =
  /\b(texting|messaging|dm'?ing|pinging|sending (you|it|that|this|over)|i'?ll (text|message|dm|ping|send)|moving (this|us|it|the conversation)( over)? to|switching (this |us )?(over )?to)\b/i;
const SENDS_A_MESSAGE = /\b(send_message|post_file|send_email)\b/;
// "I'll ping you when the print finishes" promises a later event, not a send this turn.
const LATER = /\b(when|once|after|as soon as|if|whenever|until)\b/i;
const promisesASendNow = (said: string) =>
  said.split(/(?<=[.!?\n])\s+/).some((sentence) => PROMISES_A_MESSAGE.test(sentence) && !LATER.test(sentence));

// b sometimes says it's sending a message and ends the turn without sending it. Flag those turns so
// the call-ends sweep wakes the conversation to send it (channels/voice.ts). Run from the memory
// capture once a turn completes (memory/memory.ts).
export async function checkUnsentPromise(ctx: {
  messages: readonly unknown[];
  turn: { id: string; input: readonly unknown[] };
  operationId: string;
  session: { id: string; auth: { current: Caller | null } };
}) {
  const caller = ctx.session.auth.current;
  // Imported here: the sweeps and the phone bridge that use this file need none of eve.
  const { isScheduleAuth } = await import("eve/schedules");
  const { appOf } = await import("../caller.js");
  // Calls have their own sweep once they go quiet.
  if (!caller || isScheduleAuth(caller) || appOf(caller) === "voice") return;
  const messages = ctx.messages as Message[];
  const turn = messages.slice(turnStart(messages, ctx.turn));
  if (turn.some((m) => m.role === "user" && textOf(m).startsWith(UNSENT_PROMISE_MARKER))) return;
  const said = textOf([...turn].reverse().find((m) => m.role === "assistant") ?? { role: "assistant", content: "" });
  if (!promisesASendNow(said)) return;
  // Tool calls and their inputs, wherever eve puts them, without the reply's own words.
  if (SENDS_A_MESSAGE.test(JSON.stringify(turn.filter((m) => m.role !== "user")))) return;
  await flagUnsentPromise({ operationId: ctx.operationId, sessionId: ctx.session.id, auth: caller, said });
}

/** Claims every unsent promise from the last hour; each is returned once. */
export async function claimUnsentPromises() {
  const r = await (
    await promises()
  ).query(
    `update b_unsent_promise set woken_at = now()
     where operation_id in (select operation_id from b_unsent_promise where woken_at is null and created_at > now() - interval '1 hour' limit 5)
     returning session_id, auth, said`,
  );
  return r.rows as { session_id: string; auth: unknown; said: string }[];
}

// Never share the old unkeyed queue with bridges or app instances during a rolling upgrade.
const openings = () =>
  open(
    "phone-openings",
    `create table if not exists b_phone_opening (
    bridge_id text primary key, call_id text unique not null, text text not null,
    session_id text not null, expires_at_ms bigint not null);`,
  );

function bridgeId(value?: string | null) {
  if (!value || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value)) return null;
  const hex = value.replaceAll("-", "").toLowerCase();
  return /^0+$/.test(hex) ? null : hex;
}

export async function leaveOpening(call: Call, text: string, sessionId: string, timeout: number) {
  const id = bridgeId(call.b_call_id);
  if (!id || !call.call_id || call.flow !== "b-voice" || call.ended_at || !["queued", "ringing", "answered"].includes(call.state))
    return false;
  const pool = await openings();
  const now = Date.now();
  await pool.query(`delete from b_phone_opening where expires_at_ms <= $1`, [now]);
  const r = await pool.query(
    `insert into b_phone_opening (bridge_id, call_id, text, session_id, expires_at_ms) values ($1, $2, $3, $4, $5) on conflict do nothing`,
    [id, call.call_id, text.slice(0, 1000), sessionId, now + timeout * 1000],
  );
  return r.rowCount === 1;
}

export async function discardOpening(callId: string) {
  await (await openings()).query(`delete from b_phone_opening where call_id = $1`, [callId]);
}

export async function takeOpening(socketId: string | null) {
  const id = bridgeId(socketId);
  if (!id) return null;
  const r = await (
    await openings()
  ).query(`delete from b_phone_opening where bridge_id = $1 returning call_id, text, session_id, expires_at_ms`, [id]);
  const row = r.rows[0];
  if (!row || row.expires_at_ms <= Date.now()) return null;
  // A missed or remotely ended call may have no local hang_up_call. Fail closed on stale status.
  const call = await pbx<Call>("GET", `/v1/calls/${encodeURIComponent(row.call_id)}`, undefined, AbortSignal.timeout(2000));
  if (
    "error" in call ||
    "needsConfirmation" in call ||
    call.call_id !== row.call_id ||
    bridgeId(call.b_call_id) !== id ||
    call.flow !== "b-voice" ||
    call.state !== "answered" ||
    call.ended_at ||
    row.expires_at_ms <= Date.now()
  )
    return null;
  return { text: row.text as string, session_id: row.session_id as string };
}
