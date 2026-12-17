// b's index of the owner's Home Assistant logbook: who turned what on, which automation fired, what
// went unavailable. Home Assistant's recorder forgets after about ten days; b keeps 90 days in
// Postgres so it can answer "when did the garage door last open" and spot patterns.
import { db as open } from "../db.js";

const KEEP_DAYS = 90;
// A first index, or one after a long gap, starts this far back.
const FIRST_HOURS = 24;
// Home Assistant can commit an entry after a newer one was indexed; re-reading a few minutes catches it.
const OVERLAP_MS = 5 * 60_000;

const db = () =>
  open(
    "home-events",
    `create table if not exists ha_event (
      id bigserial primary key,
      at timestamptz not null,
      entity_id text,
      domain text,
      name text,
      state text,
      message text,
      context jsonb,
      key text not null unique
    );
    create index if not exists ha_event_at on ha_event (at desc);
    create index if not exists ha_event_entity on ha_event (entity_id, at desc);`,
  );

type Entry = {
  when: string;
  entity_id?: string;
  domain?: string;
  name?: string;
  state?: string;
  message?: string;
  [context: `context_${string}`]: unknown;
};

/** Pulls logbook entries since the newest one indexed and stores them. Cheap to call before every search. */
export async function indexEvents(signal?: AbortSignal) {
  const pool = await db();
  const { rest } = await import("./home-assistant.js");
  const { rows } = await pool.query<{ newest: Date | null }>(`select max(at) as newest from ha_event`);
  const floor = Date.now() - FIRST_HOURS * 3600_000;
  const since = new Date(Math.max((rows[0]?.newest?.getTime() ?? 0) - OVERLAP_MS, floor));
  const entries = await rest<Entry[]>(`/api/logbook/${since.toISOString()}?end_time=${encodeURIComponent(new Date().toISOString())}`, {
    signal,
  });
  const items = entries.map((e) => {
    const context = Object.fromEntries(Object.entries(e).filter(([k]) => k.startsWith("context_")));
    return {
      at: e.when,
      entity_id: e.entity_id ?? null,
      domain: e.domain ?? e.entity_id?.split(".")[0] ?? null,
      name: e.name ?? null,
      state: e.state ?? null,
      message: e.message ?? null,
      context: Object.keys(context).length ? context : null,
      key: [e.when, e.entity_id, e.state, e.message].join("|"),
    };
  });
  const { rowCount } = await pool.query(
    `insert into ha_event (at, entity_id, domain, name, state, message, context, key)
     select at, entity_id, domain, name, state, message, context, key
     from jsonb_to_recordset($1::jsonb) as e(at timestamptz, entity_id text, domain text, name text, state text, message text, context jsonb, key text)
     on conflict (key) do nothing`,
    [JSON.stringify(items)],
  );
  await pool.query(`delete from ha_event where at < now() - make_interval(days => $1)`, [KEEP_DAYS]);
  return { fetched: entries.length, added: rowCount ?? 0, since: since.toISOString() };
}

/** Searches the index. `text` matches the entity id, name, state, message, and what caused it. */
export async function searchEvents(q: { text?: string; hours: number; limit?: number }) {
  const pool = await db();
  const args: unknown[] = [q.hours];
  // make_interval takes whole hours only; "the last 30 minutes" is 0.5.
  const where = ["at > now() - $1 * interval '1 hour'"];
  for (const word of (q.text ?? "").split(/\s+/).filter(Boolean)) {
    args.push(`%${word}%`);
    where.push(
      `(entity_id ilike $${args.length} or name ilike $${args.length} or state ilike $${args.length} or message ilike $${args.length} or context::text ilike $${args.length})`,
    );
  }
  args.push(Math.min(q.limit ?? 100, 500));
  const { rows } = await pool.query(
    `select at, entity_id, name, state, message, context from ha_event where ${where.join(" and ")} order by at desc limit $${args.length}`,
    args,
  );
  const busiest = await pool.query(
    `select entity_id, count(*)::int as events from ha_event where ${where.join(" and ")} and entity_id is not null
     group by entity_id order by events desc limit 10`,
    args.slice(0, -1),
  );
  return { events: JSON.parse(JSON.stringify(rows)), busiest: busiest.rows };
}
