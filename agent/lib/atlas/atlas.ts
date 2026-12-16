// The atlas: b's model of everything its owner has. Collectors report what each source holds right now;
// the atlas diffs that against what it knew and records every addition, change, and removal.
import { createHash } from "node:crypto";
import { db as open } from "../db.js";

export interface Found {
  /** Stable within the source and kind, such as a DNS record ID or a MAC address. */
  key: string;
  kind: string;
  name: string;
  /** Where to find it: a URL, hostname, or address. */
  locator?: string;
  data: Record<string, unknown>;
  /** The fields whose change is worth noticing. Defaults to all of `data`. */
  stable?: unknown;
}

const db = () =>
  open(
    "atlas",
    `create table if not exists atlas_thing (
      id text primary key,
      source text not null,
      kind text not null,
      name text not null,
      locator text,
      data jsonb not null,
      hash text not null,
      first_seen timestamptz not null default now(),
      last_seen timestamptz not null default now(),
      changed_at timestamptz not null default now(),
      gone_at timestamptz
    );
    create index if not exists atlas_thing_source on atlas_thing (source);
    alter table atlas_thing add column if not exists explored_at timestamptz;
    alter table atlas_thing add column if not exists notes text;
    create table if not exists atlas_change (
      id bigserial primary key,
      thing_id text not null,
      source text not null,
      kind text not null,
      name text not null,
      change text not null,
      before jsonb,
      after jsonb,
      at timestamptz not null default now()
    );
    create index if not exists atlas_change_at on atlas_change (at desc);
    create table if not exists atlas_run (
      source text primary key,
      at timestamptz not null,
      ok boolean not null,
      error text,
      count int,
      added int,
      changed int,
      removed int
    );`,
  );

// Rows carry Date objects; tool results must be plain JSON.
const json = <T>(rows: T[]): T[] => JSON.parse(JSON.stringify(rows));

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

/** Replaces what the atlas knows about `source` with `found`, recording the differences. */
export async function record(source: string, found: Found[]) {
  const pool = await db();
  const seen = new Set<string>();
  const items = [];
  for (const f of found) {
    const id = `${source}:${f.kind}:${f.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, kind: f.kind, name: f.name, locator: f.locator, data: f.data, hash: hash(f.stable ?? f.data) });
  }

  // All three writes see the same pre-refresh snapshot and touch disjoint rows. RETURNING
  // feeds the history and run counts without a round trip per item, even for an empty scan.
  const { rows } = await pool.query<{ added: number; changed: number; removed: number }>(
    `with incoming as (
       select * from jsonb_to_recordset($2::jsonb) as f(id text, kind text, name text, locator text, data jsonb, hash text)
     ), added as (
       insert into atlas_thing (id, source, kind, name, locator, data, hash)
       select id, $1, kind, name, locator, data, hash from incoming f
       where not exists (select from atlas_thing t where t.source = $1 and t.id = f.id)
       returning id, kind, name, data
     ), refreshed as (
       update atlas_thing t set name = f.name, locator = f.locator, data = f.data, hash = f.hash, last_seen = now(),
         gone_at = null, changed_at = case when t.gone_at is not null or t.hash <> f.hash then now() else t.changed_at end
       from incoming f where t.source = $1 and t.id = f.id
       returning t.id, f.kind, t.name, t.data, t.hash
     ), removed as (
       update atlas_thing t set gone_at = now() where t.source = $1 and t.gone_at is null
         and not exists (select from incoming f where f.id = t.id)
       returning id, kind, name, data
     ), changes as (
       insert into atlas_change (thing_id, source, kind, name, change, before, after)
       select id, $1, kind, name, 'added', null::jsonb, data from added
       union all
       select r.id, $1, r.kind, r.name, case when t.gone_at is null then 'changed' else 'returned' end,
         case when t.gone_at is null then t.data end, r.data
       from refreshed r join atlas_thing t using (id)
       where t.gone_at is not null or t.hash <> r.hash
       union all
       select id, $1, kind, name, 'removed', data, null from removed
       returning change
     )
     insert into atlas_run (source, at, ok, error, count, added, changed, removed)
     select $1, now(), true, null, $3, count(*) filter (where change = 'added'),
       count(*) filter (where change in ('changed', 'returned')), count(*) filter (where change = 'removed') from changes
     on conflict (source) do update set at = now(), ok = true, error = null, count = excluded.count,
       added = excluded.added, changed = excluded.changed, removed = excluded.removed
     returning added, changed, removed`,
    [source, JSON.stringify(items), items.length],
  );
  return rows[0]!;
}

/** Records a collector failure without touching what the atlas knows from earlier runs. */
export async function recordFailure(source: string, error: unknown) {
  const pool = await db();
  await pool.query(
    `insert into atlas_run (source, at, ok, error) values ($1, now(), false, $2)
     on conflict (source) do update set at = now(), ok = false, error = $2`,
    [source, String((error as Error)?.message ?? error).slice(0, 1000)],
  );
}

export async function runs() {
  const pool = await db();
  const { rows } = await pool.query(`select * from atlas_run order by source`);
  return rows as { source: string; at: Date; ok: boolean; error: string | null; count: number | null }[];
}

export async function search(q: {
  text?: string;
  kind?: string;
  source?: string;
  includeGone?: boolean;
  unexplored?: boolean;
  limit?: number;
}) {
  const pool = await db();
  const where = [q.includeGone ? "true" : "gone_at is null"];
  if (q.unexplored) where.push("explored_at is null");
  const args: unknown[] = [];
  if (q.text) {
    args.push(`%${q.text}%`);
    where.push(
      `(name ilike $${args.length} or kind ilike $${args.length} or locator ilike $${args.length} or data::text ilike $${args.length} or notes ilike $${args.length})`,
    );
  }
  if (q.kind) where.push(`kind = $${args.push(q.kind)}`);
  if (q.source) where.push(`source like $${args.push(`${q.source}%`)}`);
  args.push(Math.min(q.limit ?? 50, 200));
  const { rows } = await pool.query(
    `select id, source, kind, name, locator, data, notes, explored_at, first_seen, last_seen, gone_at from atlas_thing
      where ${where.join(" and ")} order by ${q.unexplored ? "first_seen" : "changed_at"} desc limit $${args.length}`,
    args,
  );
  return json(rows);
}

/** Records what b learned about a thing, such as how to use it and the skill it wrote. Collectors never touch it. */
export async function learn(id: string, notes: string) {
  const pool = await db();
  const { rows } = await pool.query(`update atlas_thing set notes = $2, explored_at = now() where id = $1 returning id, name`, [id, notes]);
  return rows[0] as { id: string; name: string } | undefined;
}

export async function changes(sinceHours = 24, limit = 50) {
  const pool = await db();
  const { rows } = await pool.query(
    `select source, kind, name, change, before, after, at from atlas_change
      where at > now() - make_interval(hours => $1) order by at desc limit $2`,
    [sinceHours, Math.min(limit, 200)],
  );
  return json(rows);
}

export async function summary() {
  const pool = await db();
  const { rows } = await pool.query(
    `select source, kind, count(*)::int as n, count(explored_at)::int as explored from atlas_thing where gone_at is null
      group by source, kind order by source, kind`,
  );
  return rows as { source: string; kind: string; n: number; explored: number }[];
}
