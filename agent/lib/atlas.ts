// The atlas: b's model of everything its owner has. Collectors report what each source holds right now;
// the atlas diffs that against what it knew and records every addition, change, and removal.
import { createHash } from "node:crypto";
import { db as open } from "./db.js";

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
  const client = await pool.connect();
  const counts = { added: 0, changed: 0, removed: 0 };
  try {
    await client.query("begin");
    const { rows } = await client.query(`select id, hash, data, gone_at from atlas_thing where source = $1`, [source]);
    const known = new Map(rows.map((r) => [r.id as string, r]));
    const seen = new Set<string>();
    const change = (id: string, f: { kind: string; name: string }, kind: string, before: unknown, after: unknown) =>
      client.query(
        `insert into atlas_change (thing_id, source, kind, name, change, before, after) values ($1, $2, $3, $4, $5, $6, $7)`,
        [id, source, f.kind, f.name, kind, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after)],
      );
    for (const f of found) {
      const id = `${source}:${f.kind}:${f.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const h = hash(f.stable ?? f.data);
      const old = known.get(id);
      if (!old) {
        await client.query(
          `insert into atlas_thing (id, source, kind, name, locator, data, hash) values ($1, $2, $3, $4, $5, $6, $7)`,
          [id, source, f.kind, f.name, f.locator ?? null, JSON.stringify(f.data), h],
        );
        await change(id, f, "added", undefined, f.data);
        counts.added++;
        continue;
      }
      const changed = old.hash !== h;
      await client.query(
        `update atlas_thing set name = $2, locator = $3, data = $4, hash = $5, last_seen = now(), gone_at = null
          ${changed || old.gone_at ? ", changed_at = now()" : ""} where id = $1`,
        [id, f.name, f.locator ?? null, JSON.stringify(f.data), h],
      );
      if (old.gone_at) await change(id, f, "returned", undefined, f.data);
      else if (changed) await change(id, f, "changed", old.data, f.data);
      if (old.gone_at || changed) counts.changed++;
    }
    for (const [id, old] of known) {
      if (seen.has(id) || old.gone_at) continue;
      const r = await client.query(`update atlas_thing set gone_at = now() where id = $1 returning kind, name`, [id]);
      await change(id, r.rows[0], "removed", old.data, undefined);
      counts.removed++;
    }
    await client.query(
      `insert into atlas_run (source, at, ok, error, count, added, changed, removed) values ($1, now(), true, null, $2, $3, $4, $5)
       on conflict (source) do update set at = now(), ok = true, error = null, count = $2, added = $3, changed = $4, removed = $5`,
      [source, seen.size, counts.added, counts.changed, counts.removed],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  return counts;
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

export async function search(q: { text?: string; kind?: string; source?: string; includeGone?: boolean; limit?: number }) {
  const pool = await db();
  const where = [q.includeGone ? "true" : "gone_at is null"];
  const args: unknown[] = [];
  if (q.text) {
    args.push(`%${q.text}%`);
    where.push(`(name ilike $${args.length} or kind ilike $${args.length} or locator ilike $${args.length} or data::text ilike $${args.length})`);
  }
  if (q.kind) where.push(`kind = $${args.push(q.kind)}`);
  if (q.source) where.push(`source like $${args.push(`${q.source}%`)}`);
  args.push(Math.min(q.limit ?? 50, 200));
  const { rows } = await pool.query(
    `select source, kind, name, locator, data, first_seen, last_seen, gone_at from atlas_thing
      where ${where.join(" and ")} order by changed_at desc limit $${args.length}`,
    args,
  );
  return json(rows);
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
    `select source, kind, count(*)::int as n from atlas_thing where gone_at is null group by source, kind order by source, kind`,
  );
  return rows as { source: string; kind: string; n: number }[];
}
