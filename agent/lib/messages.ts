// Every message b receives and every message it says, in one table, so the mission log can show the
// conversation itself rather than only the side effects. Written from instrumentation, which sees
// all channels at once, instead of from each adapter.
//
// Kept deliberately small: direction, which channel, one line of text, when. Long messages are cut,
// because this is a log, not a transcript — the full record lives in the session.

import { db as open } from "./db.js";

export type Direction = "in" | "out";

const MAX_TEXT = 400;

const db = () =>
  open(
    "messages",
    `create table if not exists b_message (
      id bigserial primary key,
      at timestamptz not null default now(),
      dir text not null,
      channel text not null,
      who text,
      text text not null
    );
    create index if not exists b_message_recent on b_message (at desc, id desc);`,
  );

/** Records one message. Never throws: a mission log must not break the thing it watches. */
export async function logMessage(m: { dir: Direction; channel: string; who?: string | null; text: string }) {
  const text = m.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  if (!text) return;
  try {
    await (await db()).query(`insert into b_message (dir, channel, who, text) values ($1, $2, $3, $4)`, [
      m.dir,
      m.channel.slice(0, 40),
      m.who?.slice(0, 80) ?? null,
      text,
    ]);
  } catch (error) {
    console.error("message log failed", error);
  }
}

export type LoggedMessage = { id: string; at: string; dir: Direction; channel: string; who: string | null; text: string };

export async function recentMessages(since: string | null, limit = 60): Promise<LoggedMessage[]> {
  const after = since ?? new Date(Date.now() - 30 * 60_000).toISOString();
  const { rows } = await (await db()).query(
    `select id, at, dir, channel, who, text from b_message where at > $1 order by at desc, id desc limit $2`,
    [after, Math.min(Math.max(limit, 1), 200)],
  );
  return rows
    .map((r: any) => ({
      id: String(r.id),
      at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
      dir: r.dir as Direction,
      channel: r.channel,
      who: r.who,
      text: r.text,
    }))
    .reverse();
}
