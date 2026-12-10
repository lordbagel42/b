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

/** The turn b gets after a call ends; `how` says how it ended, else that it went quiet. */
export function callEnded(how?: string) {
  return [
    `[The voice conversation above (a phone call, or the speaker in his room) has ended. ${how ?? "Nothing has been said on it for a few minutes"}. Nobody hears what you write in this turn.]`,
    "If you told your owner during it that you'd text him, send details, or do something afterwards, do it now:",
    'text him with send_message (channel "imessage", to ""), and start any work you promised.',
    "If nothing was left open, do nothing and reply with just: nothing open.",
  ].join("\n");
}

export const UNSENT_PROMISE_MARKER = "[Your last reply promised a message";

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
