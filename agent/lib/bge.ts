import type { Chunk } from "./relevant.js";

// Schedules and workers retain their OpenAI query cache.
export function memoryMode(app?: string) {
  if (!app || !["slack", "voice", "sms", "whatsapp", "imessage", "mcp"].includes(app)) return "openai";
  return process.env.B_MEMORY_EMBEDDING ?? (process.env.VERCEL ? "bge" : "openai");
}

async function runtime(): Promise<typeof import("../../scripts/bge-runtime.js")> {
  const { pathToFileURL } = await import("node:url");
  const dir = process.env.VERCEL ? "bge" : "node_modules/.cache/bge-base-v1.5";
  return import(pathToFileURL(`${process.cwd()}/${dir}/runtime.mjs`).href);
}

// Importing the runtime starts one worker per instance. Never wait for model loading on a turn.
export function warmBge(mode: string) {
  if (mode === "bge") void runtime().catch(() => undefined);
}

// Version the table with the model. Identical chunk IDs in the OpenAI table are not compatible.
const schema = `create extension if not exists vector;
  create table if not exists memory_bge_base_v15 (id text primary key, embedding vector(768) not null)`;

export async function localScores(query: string, ids: string[], passages: string[], signal: AbortSignal) {
  const worker = await runtime();
  if (!worker.ready) return null;
  const { db } = await import("./db.js");
  const { waitUntil } = await import("@vercel/functions");
  const pool = await db("memory-bge", schema);
  signal.throwIfAborted();
  const unique = new Map(ids.map((id, i) => [id, passages[i]]));
  const [vector, { rows }] = await Promise.all([
    worker.embed(query, "query", signal),
    pool.query<{ id: string }>("select id from memory_bge_base_v15 where id = any($1)", [Array.from(unique.keys())]),
  ]);
  signal.throwIfAborted();
  for (const { id } of rows) unique.delete(id);
  if (unique.size) {
    // Incremental backfill, never on the response path. One write per slice, not per note.
    const fill = async () => {
      const deadline = Date.now() + 5_000;
      const keys: string[] = [];
      const vectors: string[] = [];
      for (const [id, text] of Array.from(unique).slice(0, 32)) {
        if (Date.now() >= deadline) break;
        vectors.push(JSON.stringify(await worker.embed(text, "passage")));
        keys.push(id);
      }
      await pool.query(
        `insert into memory_bge_base_v15 (id, embedding) select * from unnest($1::text[], $2::vector[]) on conflict do nothing`,
        [keys, vectors],
      );
    };
    waitUntil(fill().catch(() => console.warn("memory_bge fill failed")));
    console.log("memory_bge", { missing: unique.size, indexed: rows.length });
    return null;
  }
  const near = await pool.query<{ id: string; score: number }>(
    `select id, 1 - (embedding <=> $1::vector) as score from memory_bge_base_v15
     where id = any($2) order by embedding <=> $1::vector limit 40`,
    [JSON.stringify(vector), ids],
  );
  const scores = new Map(near.rows.map(({ id, score }) => [id, score]));
  return ids.map((id) => scores.get(id) ?? 0);
}

// Log only agreement, not queries, paths or snippets. Agreement isn't a relevance label.
export function comparePicks(baseline: Chunk[], local: Chunk[], ms: number, confident: boolean) {
  console.log("memory_bge", {
    ms,
    confident,
    baseline: baseline.length,
    local: local.length,
    sameFirst: baseline.length && local.length ? baseline[0] === local[0] : null,
    overlap: local.filter((chunk) => baseline.includes(chunk)).length,
    retainedFirst: baseline.length ? local.slice(0, 3).includes(baseline[0]) : null,
  });
}
