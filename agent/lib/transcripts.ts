// Every finished turn, stored in Postgres so b can search what was actually said
// and the nightly dream can check notes against the source.

import type { Pool } from "pg";

import { LOG_TABLES, runReadOnly } from "./sql-guard.js";

let pool: Promise<Pool> | undefined;

async function db() {
  pool ??= (async () => {
    const { default: pg } = await import("pg");
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString) throw new Error("Transcripts aren't configured (POSTGRES_URL is missing).");
    const client = new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 5_000 });
    // Neon closes idle connections; without a listener that error would crash the function.
    client.on("error", (error) => console.error("transcripts pool error", error));
    // The advisory lock stops two cold starts from racing to create the table.
    await client.query(`
      SELECT pg_advisory_xact_lock(hashtext('b_transcript'));
      CREATE TABLE IF NOT EXISTS b_transcript (
        id bigserial PRIMARY KEY,
        operation_id text NOT NULL,
        position int NOT NULL,
        session_id text NOT NULL,
        place text,
        author text,
        role text NOT NULL,
        text text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        search tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
        UNIQUE (operation_id, position)
      );
      CREATE INDEX IF NOT EXISTS b_transcript_search ON b_transcript USING gin (search);
      CREATE INDEX IF NOT EXISTS b_transcript_created ON b_transcript (created_at);
      CREATE INDEX IF NOT EXISTS b_transcript_session ON b_transcript (session_id, id);
      -- Which app a line came from (slack, imessage, whatsapp, voice, ...), so b can find
      -- "our iMessage conversation". Older rows take it from the session's speaker.
      ALTER TABLE b_transcript ADD COLUMN IF NOT EXISTS app text;
      UPDATE b_transcript t SET app = s.app
        FROM (SELECT session_id, min(split_part(author, ':', 1)) AS app FROM b_transcript
              WHERE role = 'user' AND author LIKE '%:%' GROUP BY session_id) s
        WHERE t.app IS NULL AND t.session_id = s.session_id;
    `).catch(async (error) => {
      await client.end().catch(() => {});
      throw error;
    });
    return client;
  })().catch((error) => {
    pool = undefined;
    throw error;
  });
  return pool;
}

export type TranscriptLine = { role: string; text: string; author?: string };

// operationId makes a retried capture a no-op instead of a duplicate.
export async function saveTurn(
  turn: { operationId: string; sessionId: string; place?: string; app?: string; lines: TranscriptLine[] },
  signal?: AbortSignal,
) {
  if (!turn.lines.length) return;
  signal?.throwIfAborted();
  const client = await db();
  const values: unknown[] = [];
  const rows = turn.lines.map((line, position) => {
    values.push(turn.operationId, position, turn.sessionId, turn.place ?? null, turn.app ?? null, line.author ?? null, line.role, line.text);
    const n = values.length;
    return `(${Array.from({ length: 8 }, (_, i) => `$${n - 7 + i}`).join(", ")})`;
  });
  await client.query(
    `INSERT INTO b_transcript (operation_id, position, session_id, place, app, author, role, text)
     VALUES ${rows.join(", ")} ON CONFLICT (operation_id, position) DO NOTHING`,
    values,
  );
}

export type TranscriptHit = {
  at: string;
  sessionId: string;
  place: string | null;
  app: string | null;
  author: string | null;
  role: string;
  text: string;
};

function hit(row: Record<string, unknown>): TranscriptHit {
  return {
    at: (row.created_at as Date).toISOString(),
    sessionId: row.session_id as string,
    place: row.place as string | null,
    app: row.app as string | null,
    author: row.author as string | null,
    role: row.role as string,
    text: row.text as string,
  };
}

// Keyword search ranked by relevance, newest first on ties. Accepts web-style queries: "exact phrase", or, -word.
// When no line has every word, it falls back to lines with any of them, so a long query still finds something.
export async function search(
  query: { text: string; app?: string; since?: string; until?: string; limit: number },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const client = await db();
  const run = async (text: string) =>
    (
      await client.query(
        `SELECT created_at, session_id, place, app, author, role, text
         FROM b_transcript, websearch_to_tsquery('english', $1) q
         WHERE search @@ q
           AND ($2::timestamptz IS NULL OR created_at >= $2)
           AND ($3::timestamptz IS NULL OR created_at < $3)
           AND ($5::text IS NULL OR app = $5)
         ORDER BY ts_rank(search, q) DESC, created_at DESC
         LIMIT $4`,
        [text, query.since ?? null, query.until ?? null, query.limit, query.app ?? null],
      )
    ).rows.map(hit);
  const hits = await run(query.text);
  const words = query.text.match(/"[^"]+"|-?\S+/g) ?? [];
  const anyOf = words.filter((w) => !w.startsWith("-") && w.toLowerCase() !== "or");
  if (hits.length || anyOf.length < 2) return { hits, matched: "all words" };
  return { hits: await run(anyOf.join(" or ")), matched: "any word" };
}

// how much of the raw record sits behind a query, so recall can hint that deeper reading exists
// without pulling those lines in: distinct other sessions matching the same terms related() uses.
export async function reach(query: { text: string; excludeSession: string; terms: string }) {
  const { words: meaningful } = await import("./relevant.js");
  const source = query.terms?.trim() ? query.terms : query.text;
  const words = [...new Set(meaningful(source))];
  if (words.length < 2) return { sessions: 0, latest: null as string | null };
  const client = await db();
  // The two newest sessions come back too, so a caller that couldn't exclude its session here (recall
  // run before the turn knows it) can still take it out of the count.
  const { rows } = await client.query(
    `SELECT session_id, max(created_at) AS latest, count(*) OVER () AS sessions
     FROM b_transcript, plainto_tsquery('english', $1) q
     WHERE search @@ q
       AND session_id <> $2
       AND created_at > now() - interval '90 days'
       AND (app IS NULL OR app NOT IN ('worker', 'worker-report', 'events', 'mcp', 'eval'))
       AND (role = 'assistant' OR author LIKE '%(owner)' OR author LIKE 'voice:owner %')
     GROUP BY session_id ORDER BY latest DESC LIMIT 2`,
    [words.join(" "), query.excludeSession],
  );
  const iso = (at: unknown) => (at instanceof Date ? at.toISOString() : at ? new Date(at as string).toISOString() : null);
  return {
    sessions: Number(rows[0]?.sessions ?? 0),
    latest: iso(rows[0]?.latest),
    newest: rows.map((row) => ({ session: row.session_id as string, latest: iso(row.latest) })),
  };
}

// Lines from other conversations that contain every meaningful word of `text`, for recall. Only the
// owner's own words and b's replies: not workers, webhooks, their coding agent, or guests.
export async function related(query: { text: string; excludeSession: string; limit: number }, signal?: AbortSignal) {
  // Postgres stems the words itself.
  const { words: meaningful } = await import("./relevant.js");
  const words = [...new Set(meaningful(query.text))];
  // One word matches too much of the record to be worth carrying.
  if (words.length < 2) return [];
  signal?.throwIfAborted();
  const client = await db();
  const { rows } = await client.query(
    `SELECT created_at, session_id, place, app, author, role, text
     FROM b_transcript, plainto_tsquery('english', $1) q
     WHERE search @@ q
       AND session_id <> $2
       AND created_at > now() - interval '90 days'
       AND (app IS NULL OR app NOT IN ('worker', 'worker-report', 'events', 'mcp', 'eval'))
       AND (role = 'assistant' OR author LIKE '%(owner)' OR author LIKE 'voice:owner %')
     ORDER BY ts_rank(search, q) DESC, created_at DESC
     LIMIT $3`,
    [words.join(" "), query.excludeSession, query.limit],
  );
  return rows.map(hit);
}

// The most recent conversations, newest first, with who spoke and how each ended, so b can pick
// up "our iMessage conversation" from another app.
export async function recent(query: { app?: string; hours: number; limit: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const client = await db();
  const { rows } = await client.query(
    `SELECT session_id, max(app) AS app, max(place) AS place, min(created_at) AS started, max(created_at) AS last, count(*) AS lines,
            (array_agg(left(text, 240) ORDER BY created_at DESC, id DESC))[1] AS last_line,
            (array_agg(left(text, 240) ORDER BY created_at DESC, id DESC) FILTER (WHERE role = 'user'))[1] AS last_from_them
     FROM b_transcript
     WHERE created_at >= now() - make_interval(hours => $1) AND ($2::text IS NULL OR app = $2)
     GROUP BY session_id ORDER BY last DESC LIMIT $3`,
    [query.hours, query.app ?? null, query.limit],
  );
  return rows.map((r) => ({
    sessionId: r.session_id as string,
    app: r.app as string | null,
    place: r.place as string | null,
    started: (r.started as Date).toISOString(),
    last: (r.last as Date).toISOString(),
    lines: Number(r.lines),
    lastFromThem: r.last_from_them as string | null,
    lastLine: r.last_line as string | null,
  }));
}

// Everything said in a time window, oldest first, for reading whole conversations back.
export async function between(query: { since: string; until?: string; sessionId?: string; limit: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const client = await db();
  const { rows } = await client.query(
    `SELECT created_at, session_id, place, app, author, role, text
     FROM b_transcript
     WHERE created_at >= $1
       AND ($2::timestamptz IS NULL OR created_at < $2)
       AND ($3::text IS NULL OR session_id = $3)
     ORDER BY created_at, id
     LIMIT $4`,
    [query.since, query.until ?? null, query.sessionId ?? null, query.limit],
  );
  return rows.map(hit);
}

// The owner's last one-on-one conversation with b on another app, as its newest lines, so a new
// conversation picks up where they left off. One-on-one means a DM, a text chat, or a call: no
// guest ever spoke in it and it isn't a Slack channel, so nothing private reaches a group.
const privateApps = ["slack", "imessage", "whatsapp", "voice"];

export async function ownerElsewhere(query: { excludeSession: string; currentApp: string; lines: number }, signal?: AbortSignal) {
  if (!privateApps.includes(query.currentApp)) return null;
  signal?.throwIfAborted();
  const client = await db();
  const { rows } = await client.query(
    `WITH recent AS (
       SELECT created_at, id, session_id, place, app, author, role, text FROM b_transcript
       WHERE created_at BETWEEN now() - interval '2 hours' AND now() AND session_id <> $1
     ), latest AS (
       SELECT session_id, app FROM recent
       WHERE app = ANY($2::text[]) AND app <> $3
       GROUP BY session_id, app
       HAVING bool_or(role = 'user')
          AND bool_and(role <> 'user' OR coalesce(author LIKE '%(owner)' OR author LIKE 'voice:owner%', false))
          AND bool_and(app <> 'slack' OR coalesce(place ~ '^slack:[^:]+:D', false))
       ORDER BY max(created_at) DESC LIMIT 1
     ) SELECT * FROM (
       SELECT recent.* FROM recent JOIN latest USING (session_id, app)
       ORDER BY created_at DESC, id DESC LIMIT $4
     ) t ORDER BY created_at, id`,
    [query.excludeSession, privateApps, query.currentApp, query.lines],
  );
  return rows.map(hit);
}

// a compact map of the log database for the owner, because b must see real tables and columns before writing SQL against them.
export async function describeLog() {
  const client = await db();
  // one scan of the catalog plus row estimates gives the shape without counting every table.
  // an unanalyzed table reports -1 until autovacuum analyzes it, so the estimate is clamped at zero.
  const { rows: columnRows } = await client.query(
    `SELECT c.relname AS table_name, col.column_name, col.data_type, greatest(c.reltuples, 0) AS reltuples
     FROM information_schema.columns col
     JOIN pg_class c ON c.relname = col.table_name
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE col.table_schema = 'public' AND n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1)
     ORDER BY c.relname, col.ordinal_position`,
    [LOG_TABLES],
  );
  const tables = new Map<string, { table: string; rows: number; columns: string[] }>();
  for (const row of columnRows) {
    const table = row.table_name as string;
    let entry = tables.get(table);
    if (!entry) {
      entry = { table, rows: Number(row.reltuples ?? 0), columns: [] };
      tables.set(table, entry);
    }
    entry.columns.push(`${row.column_name as string} ${row.data_type as string}`);
  }
  // the transcript gets exact bounds because it is the table the log tools page through.
  const { rows: transcriptRows } = await client.query(
    `SELECT count(*) AS rows, min(created_at) AS from_at, max(created_at) AS to_at FROM b_transcript`,
  );
  const transcript = transcriptRows[0] ?? {};
  const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value ? new Date(value as string).toISOString() : null);
  const { rows: sampleRows } = await client.query(`SELECT * FROM b_transcript ORDER BY id DESC LIMIT 2`);
  const sample = sampleRows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, (value instanceof Date ? value.toISOString() : String(value ?? "")).slice(0, 200)]),
    ),
  );
  return {
    tables: [...tables.values()].map((entry) => ({ table: entry.table, rows: entry.rows, columns: entry.columns.join(", ") })),
    transcript: { rows: Number(transcript.rows ?? 0), from: iso(transcript.from_at), to: iso(transcript.to_at) },
    sample,
  };
}

// one session read back verbatim by row id, because paging needs stable anchors rather than timestamps that can tie.
/** query_log: a guardSql-checked query, run read-only over the log tables only (lib/sql-guard.ts). */
export async function queryLog(sql: string, limit: number) {
  return runReadOnly(await db(), sql, limit);
}

export async function logWindow(query: { sessionId: string; from?: number; to?: number; limit: number }) {
  const client = await db();
  const { rows } = await client.query(
    `SELECT id, role, app, created_at, text
     FROM b_transcript
     WHERE session_id = $1
       AND ($2::bigint IS NULL OR id >= $2)
       AND ($3::bigint IS NULL OR id <= $3)
     ORDER BY id
     LIMIT $4`,
    [query.sessionId, query.from ?? null, query.to ?? null, query.limit],
  );
  const lines = rows.map((row) => {
    const at = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at as string).toISOString();
    return `#${row.id as string} ${row.role as string} (${(row.app as string | null) ?? "unknown"}, ${at}): ${row.text as string}`;
  });
  let body = lines.join("\n");
  const cut = body.length > 20_000;
  if (cut) body = body.slice(0, 20_000);
  // the counts ride along so b can page before and after this window instead of guessing.
  const firstId = rows.length ? (rows[0]!.id as string) : null;
  const lastId = rows.length ? (rows.at(-1)!.id as string) : null;
  const { rows: countRows } = await client.query(
    `SELECT count(*) FILTER (WHERE $2::bigint IS NOT NULL AND id < $2) AS before,
            count(*) FILTER (WHERE $3::bigint IS NOT NULL AND id > $3) AS after,
            count(*) AS total
     FROM b_transcript WHERE session_id = $1`,
    [query.sessionId, firstId, lastId],
  );
  const counts = countRows[0] ?? {};
  const total = Number(counts.total ?? 0);
  const parts = [body];
  if (cut) parts.push("... (cut at 20000 characters; pass a narrower from/to to read the rest of this window)");
  if (rows.length) {
    parts.push(
      `${Number(counts.before ?? 0)} turns before #${firstId} and ${Number(counts.after ?? 0)} turns after #${lastId} in this session.`,
    );
  } else {
    parts.push(`No turns in this window; this session has ${total} turns in total.`);
  }
  return parts.filter((part) => part).join("\n");
}
