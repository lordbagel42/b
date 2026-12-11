// Phone calls that have gone quiet, so b can keep what it promised on them (see channels/voice.ts).
import { db as open } from "./db.js";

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
  const r = await (await db()).query(`select role, text from b_transcript where session_id = $1 order by id desc limit $2`, [
    sessionId,
    limit,
  ]);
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
  await (await promises()).query(
    `insert into b_unsent_promise (operation_id, session_id, auth, said) values ($1, $2, $3, $4) on conflict do nothing`,
    [p.operationId, p.sessionId, JSON.stringify(p.auth ?? null), p.said.slice(0, 500)],
  );
}

/** Claims every unsent promise from the last hour; each is returned once. */
export async function claimUnsentPromises() {
  const r = await (await promises()).query(
    `update b_unsent_promise set woken_at = now()
     where operation_id in (select operation_id from b_unsent_promise where woken_at is null and created_at > now() - interval '1 hour' limit 5)
     returning session_id, auth, said`,
  );
  return r.rows as { session_id: string; auth: unknown; said: string }[];
}

// What b means to say when an outbound b-voice call it placed connects ("the deploy is live"). The
// PBX bridge doesn't say which call a socket belongs to, so the next phone line to open within two
// minutes takes it. There is one owner and one call at a time, so that is the call.
const openings = () =>
  open("call-openings", `create table if not exists b_call_opening (id bigserial primary key, text text not null, created_at timestamptz not null default now());
     alter table b_call_opening add column if not exists session_id text;`);

/** `sessionId` is the conversation that placed the call, whose history the call carries. */
export async function leaveOpening(text: string, sessionId: string) {
  await (await openings()).query(`insert into b_call_opening (text, session_id) values ($1, $2)`, [text.slice(0, 1000), sessionId]);
}

export async function takeOpening(): Promise<{ text: string; session_id: string | null } | null> {
  const r = await (await openings()).query(
    `delete from b_call_opening where id = (select id from b_call_opening where created_at > now() - interval '2 minutes' order by id desc limit 1 for update skip locked) returning text, session_id`,
  );
  return (r.rows[0] as { text: string; session_id: string | null } | undefined) ?? null;
}
