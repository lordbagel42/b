// Event sources b connects itself to at runtime: a webhook URL it registers with a service, or a
// listener it writes and keeps running on a Satellite (an SSE stream, a websocket, a poll loop). Every
// source posts to /eve/v1/sources/<name> (channels/sources.ts). b keeps its recent events, and
// conversations subscribe to them through eve__subscribe with a filter, so a new source needs no code change.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { db as open } from "./db.js";

export const SOURCE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** Events kept per source for peeking and for the catalog's list of event names. */
const KEEP_EVENTS = 2000;
const MAX_EVENT_BYTES = 16 * 1024;
/** One delivery per filter per batch carries at most this many events; the rest are counted. */
export const EVENTS_PER_DELIVERY = 20;
/** Deliveries one filter may start per hour, so a loose filter on a busy source can't run up a bill of turns. */
export const DELIVERIES_PER_HOUR = 60;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface Fields {
  id?: string;
  name?: string;
  subject?: string;
  at?: string;
}

export interface Source {
  name: string;
  description: string;
  kind: "webhook" | "listener";
  fields: Fields;
  satellite: string | null;
  language: "typescript" | "python" | "bash" | null;
  code: string | null;
  credentials: string[];
  jobId: string | null;
  createdAt: string;
  lastEventAt: string | null;
  lastSeenAt: string | null;
  eventsTotal: number;
  lastError: string | null;
}

export interface SourceEvent {
  id: string;
  name: string | null;
  subject: string | null;
  at: string;
  body: Json;
}

export interface Filter {
  /** Glob over the event's name, such as "state_changed" or "temp*". */
  name?: string;
  /** Glob over the event's subject, such as "light.*" or a device ID. */
  subject?: string;
  /** Dotted paths into the event body and the value each must have; string values may use * globs. */
  where?: Record<string, string | number | boolean>;
}

// ---------- pure parts ----------

// Common spellings, tried in order when a source doesn't name its own paths: Home Assistant, Particle,
// Atom, GitHub-style webhooks, and the listener contract's own {name, subject, data}.
const DEFAULT_PATHS: Required<{ [K in keyof Fields]: string[] }> = {
  id: ["id", "event_id", "delivery"],
  name: ["name", "event", "event_type", "type", "action"],
  subject: ["subject", "entity_id", "data.entity_id", "coreid", "device_id", "device", "subject.id"],
  at: ["at", "published_at", "time_fired", "occurredAt", "timestamp", "time"],
};

export function getPath(value: Json, path: string): Json | undefined {
  let at: Json | undefined = value;
  for (const key of path.split(".")) {
    if (at === null || typeof at !== "object" || Array.isArray(at)) return undefined;
    at = at[key];
  }
  return at;
}

function scalar(value: Json | undefined): string | null {
  if (typeof value === "string") return value || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function pick(body: Json, field: keyof Fields, fields: Fields) {
  for (const path of fields[field] ? [fields[field]!] : DEFAULT_PATHS[field]) {
    const found = scalar(getPath(body, path));
    if (found) return found;
  }
  return null;
}

/** Turns one posted object into an event, reading its id, name, subject, and time from `fields` or the common spellings. */
export function normalize(body: Json, fields: Fields, receivedAt: Date): SourceEvent {
  const given = pick(body, "at", fields);
  const parsed = given ? new Date(/^\d{10}$/.test(given) ? Number(given) * 1000 : /^\d{13}$/.test(given) ? Number(given) : given) : null;
  const at = (parsed && !Number.isNaN(parsed.getTime()) ? parsed : receivedAt).toISOString();
  const name = pick(body, "name", fields);
  const subject = pick(body, "subject", fields);
  // Without an ID, the content and time stand in, so a sender's retry of one event is still one event.
  const id =
    pick(body, "id", fields) ??
    createHash("sha256")
      .update(`${at}\n${JSON.stringify(body)}`)
      .digest("hex")
      .slice(0, 32);
  return { id, name, subject, at, body };
}

/** Splits a request body into objects: NDJSON, a JSON array, or one JSON object. Throws on anything else. */
export function parseBody(raw: string, contentType: string | null): Json[] {
  const text = raw.trim();
  if (!text) return [];
  if (contentType?.includes("ndjson"))
    return text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Json);
  const parsed = JSON.parse(text) as Json;
  return Array.isArray(parsed) ? parsed : [parsed];
}

const globCache = new Map<string, RegExp>();
function glob(pattern: string, value: string | null) {
  if (value === null) return false;
  let re = globCache.get(pattern);
  if (!re) {
    re = new RegExp(
      `^${pattern
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
      "is",
    );
    globCache.set(pattern, re);
  }
  return re.test(value);
}

export function matches(filter: Filter, event: SourceEvent) {
  if (filter.name !== undefined && !glob(filter.name, event.name)) return false;
  if (filter.subject !== undefined && !glob(filter.subject, event.subject)) return false;
  for (const [path, want] of Object.entries(filter.where ?? {})) {
    const have = getPath(event.body, path);
    if (typeof want === "string" ? !glob(want, scalar(have)) : have !== want) return false;
  }
  return true;
}

/** A filter's stable key: the same filter written with its keys in another order is the same filter. */
export function filterKey(filter: Filter) {
  const sort = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, sort(x)]),
        )
      : v;
  return JSON.stringify(sort(filter));
}

// Each source's ingest token is derived from the server-only credentials key and a per-source nonce,
// so a restarted listener gets it again without storing it, rotating one source leaves the others
// alone, and leaking one source's URL exposes no other source.
export function sourceToken(name: string, nonce: string) {
  const key = process.env.B_CREDENTIALS_KEY;
  if (!key) throw new Error("B_CREDENTIALS_KEY isn't set, so sources can't be authenticated.");
  return createHmac("sha256", key).update(`source:${name}:${nonce}`).digest("base64url");
}

export function tokenMatches(name: string, nonce: string, given: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(sourceToken(name, nonce));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function publicBase() {
  const { B_PUBLIC_URL, VERCEL_ENV, VERCEL_URL } = process.env;
  return (
    B_PUBLIC_URL || (VERCEL_ENV === "production" ? "https://b.raygen.dev" : VERCEL_URL ? `https://${VERCEL_URL}` : "https://b.raygen.dev")
  );
}

export const ingestUrl = (name: string) => `${publicBase()}/eve/v1/sources/${name}`;

// ---------- storage ----------

const db = () =>
  open(
    "sources",
    `create table if not exists event_source (
      name text primary key,
      description text not null,
      kind text not null,
      fields jsonb not null default '{}',
      satellite text,
      language text,
      code text,
      credentials text[] not null default '{}',
      nonce text not null,
      job_id text,
      created_at timestamptz not null default now(),
      last_event_at timestamptz,
      last_seen_at timestamptz,
      events_total bigint not null default 0,
      last_error text
    );
    create table if not exists source_event (
      id bigserial primary key,
      source text not null,
      event_id text not null,
      name text,
      subject text,
      at timestamptz not null,
      body jsonb not null
    );
    create index if not exists source_event_recent on source_event (source, id desc);
    create table if not exists source_filter (
      source text not null,
      key text not null,
      filter jsonb not null,
      created_at timestamptz not null default now(),
      window_start timestamptz not null default now(),
      window_count int not null default 0,
      skipped int not null default 0,
      primary key (source, key)
    );`,
  );

function row(r: any): Source {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    name: r.name,
    description: r.description,
    kind: r.kind,
    fields: r.fields,
    satellite: r.satellite,
    language: r.language,
    code: r.code,
    credentials: r.credentials,
    jobId: r.job_id,
    createdAt: iso(r.created_at)!,
    lastEventAt: iso(r.last_event_at),
    lastSeenAt: iso(r.last_seen_at),
    eventsTotal: Number(r.events_total),
    lastError: r.last_error,
  };
}

export async function listSources() {
  const r = await (await db()).query(`select * from event_source order by name`);
  return r.rows.map(row);
}

export async function getSource(name: string) {
  const r = await (await db()).query(`select * from event_source where name = $1`, [name]);
  return r.rows[0] ? { ...row(r.rows[0]), nonce: r.rows[0].nonce as string } : null;
}

export async function createSource(
  s: Pick<Source, "name" | "description" | "kind" | "fields" | "satellite" | "language" | "code" | "credentials">,
) {
  const nonce = randomBytes(12).toString("base64url");
  await (
    await db()
  ).query(
    `insert into event_source (name, description, kind, fields, satellite, language, code, credentials, nonce)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [s.name, s.description, s.kind, JSON.stringify(s.fields), s.satellite, s.language, s.code, s.credentials, nonce],
  );
  return nonce;
}

export async function updateSource(
  name: string,
  s: Partial<Pick<Source, "description" | "fields" | "satellite" | "language" | "code" | "credentials" | "jobId" | "lastError">>,
) {
  const columns: Record<string, unknown> = {
    description: s.description,
    fields: s.fields && JSON.stringify(s.fields),
    satellite: s.satellite,
    language: s.language,
    code: s.code,
    credentials: s.credentials,
    job_id: s.jobId,
    last_error: s.lastError,
  };
  const set = Object.entries(columns).filter(([, v]) => v !== undefined);
  if (!set.length) return;
  await (
    await db()
  ).query(`update event_source set ${set.map(([k], i) => `${k} = $${i + 2}`).join(", ")} where name = $1`, [
    name,
    ...set.map(([, v]) => v),
  ]);
}

export async function rotateToken(name: string) {
  const nonce = randomBytes(12).toString("base64url");
  await (await db()).query(`update event_source set nonce = $2 where name = $1`, [name, nonce]);
  return nonce;
}

export async function removeSource(name: string) {
  const pool = await db();
  await pool.query(`delete from source_event where source = $1`, [name]);
  await pool.query(`delete from source_filter where source = $1`, [name]);
  const r = await pool.query(`delete from event_source where name = $1`, [name]);
  return (r.rowCount ?? 0) > 0;
}

export async function recentEvents(name: string, limit: number) {
  const r = await (
    await db()
  ).query(`select event_id as id, name, subject, at, body from source_event where source = $1 order by id desc limit $2`, [name, limit]);
  return r.rows.map((e: any) => ({ ...e, at: e.at.toISOString() })) as SourceEvent[];
}

/** The event names a source sent lately, busiest first, for the subscription catalog. */
export async function eventNames() {
  const r = await (
    await db()
  ).query(`select source, name, count(*)::int as n from source_event where name is not null group by source, name order by n desc`);
  const names = new Map<string, string[]>();
  for (const { source, name } of r.rows) names.set(source, [...(names.get(source) ?? []), name]);
  return names;
}

/** Called when a conversation subscribes, so ingest knows which filters to test events against. */
export async function recordFilter(source: string, filter: Filter) {
  await (
    await db()
  ).query(
    `insert into source_filter (source, key, filter) values ($1, $2, $3) on conflict (source, key) do update set created_at = now()`,
    [source, filterKey(filter), JSON.stringify(filter)],
  );
}

/** A delivery to make: the filter, exactly as subscribed, and the events that matched it. */
export interface Delivery {
  filter: Filter;
  id: string;
  data: { source: string; events: SourceEvent[]; more: number; skippedEarlier: number };
}

/**
 * Stores a batch from a source and works out what each subscribed filter should receive. An empty
 * batch is a heartbeat. `emit` hands one delivery to eve and says whether any conversation still holds it.
 */
export async function ingest(source: Source, bodies: Json[], emit: (d: Delivery) => Promise<boolean>) {
  const pool = await db();
  const now = new Date();
  const events = bodies.map((b) => normalize(b, source.fields, now));
  await pool.query(
    `update event_source set last_seen_at = now(), events_total = events_total + $2,
       last_event_at = case when $2 > 0 then now() else last_event_at end where name = $1`,
    [source.name, events.length],
  );
  if (!events.length) return { accepted: 0, delivered: 0 };

  const stored = events.map((e) => {
    const body = JSON.stringify(e.body);
    return { ...e, body: Buffer.byteLength(body) > MAX_EVENT_BYTES ? { truncated: true, preview: body.slice(0, 2000) } : e.body };
  });
  await pool.query(
    `insert into source_event (source, event_id, name, subject, at, body)
     select $1, e.id, e.name, e.subject, e.at, e.body from jsonb_to_recordset($2::jsonb) as e(id text, name text, subject text, at timestamptz, body jsonb)`,
    [source.name, JSON.stringify(stored)],
  );
  await pool.query(
    `delete from source_event where source = $1 and id < (select id from source_event where source = $1 order by id desc offset $2 limit 1)`,
    [source.name, KEEP_EVENTS],
  );

  const filters = await pool.query(`select key, filter, created_at from source_filter where source = $1`, [source.name]);
  let delivered = 0;
  for (const f of filters.rows as { key: string; filter: Filter; created_at: Date }[]) {
    const hits = events.filter((e) => matches(f.filter, e));
    if (!hits.length) continue;
    // Count this delivery against the filter's hour, starting a new hour when the last one is over.
    const budget = await pool.query(
      `update source_filter set
         window_count = case when window_start < now() - interval '1 hour' then 1 else window_count + 1 end,
         window_start = case when window_start < now() - interval '1 hour' then now() else window_start end
       where source = $1 and key = $2 returning window_count, skipped`,
      [source.name, f.key],
    );
    const { window_count, skipped } = budget.rows[0] ?? { window_count: 1, skipped: 0 };
    if (window_count > DELIVERIES_PER_HOUR) {
      await pool.query(`update source_filter set skipped = skipped + $3 where source = $1 and key = $2`, [source.name, f.key, hits.length]);
      continue;
    }
    if (skipped) await pool.query(`update source_filter set skipped = 0 where source = $1 and key = $2`, [source.name, f.key]);
    const sent = hits.slice(0, EVENTS_PER_DELIVERY);
    const id = createHash("sha256")
      .update(`${f.key}\n${sent.map((e) => e.id).join("\n")}`)
      .digest("hex")
      .slice(0, 32);
    // emit throws if the source was removed mid-batch; nobody can hold it then.
    const held = await emit({
      filter: f.filter,
      id,
      data: { source: source.name, events: sent, more: hits.length - sent.length, skippedEarlier: skipped },
    });
    if (held) delivered++;
    // Nobody holds this filter any more. A minute's grace covers a subscription eve hasn't stored yet.
    else if (f.created_at.getTime() < Date.now() - 60_000) {
      await pool.query(`delete from source_filter where source = $1 and key = $2`, [source.name, f.key]);
    }
  }
  return { accepted: events.length, delivered };
}

export async function setHealth(name: string, lastError: string | null) {
  await (await db()).query(`update event_source set last_error = $2 where name = $1`, [name, lastError]);
}
