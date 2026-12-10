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
