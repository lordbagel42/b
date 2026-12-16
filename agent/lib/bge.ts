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

// BGE answers only when its index holds nearly every chunk, so a note it hasn't embedded yet can't
// quietly drop out of recall. The scheduled indexer (agent/schedules/bge-index.ts) keeps it there.
const MIN_COVERAGE = 0.95;
// Passages per insert, so a slow or cut-off run still keeps what it embedded.
const SLICE = 32;

/** Embeds passages missing from the index until `deadline`, one insert per slice. Returns how many it had to do and did. */
async function backfill(entries: { id: string; text: string }[], deadline: number) {
  const worker = await runtime();
  const { db } = await import("./db.js");
  const pool = await db("memory-bge", schema);
  const unique = new Map(entries.map(({ id, text }) => [id, text]));
  const { rows } = await pool.query<{ id: string }>("select id from memory_bge_base_v15 where id = any($1)", [Array.from(unique.keys())]);
  for (const { id } of rows) unique.delete(id);
  const missing = Array.from(unique);
  let inserted = 0;
  for (let at = 0; at < missing.length && Date.now() < deadline; at += SLICE) {
    const keys: string[] = [];
    const vectors: string[] = [];
    for (const [id, text] of missing.slice(at, at + SLICE)) {
      if (Date.now() >= deadline) break;
      vectors.push(JSON.stringify(await worker.embed(text, "passage")));
      keys.push(id);
    }
    await pool.query(
      `insert into memory_bge_base_v15 (id, embedding) select * from unnest($1::text[], $2::vector[]) on conflict do nothing`,
      [keys, vectors],
    );
    inserted += keys.length;
  }
  return { missing: missing.length, inserted };
}

/** Cosine scores for each chunk from the BGE index, null for a chunk not indexed yet; null overall when the worker or index can't answer. */
export async function localScores(query: string, ids: string[], passages: string[], signal: AbortSignal) {
  const worker = await runtime();
  if (!worker.ready) return null;
  const { db } = await import("./db.js");
  const { waitUntil } = await import("@vercel/functions");
  const pool = await db("memory-bge", schema);
  signal.throwIfAborted();
  const [vector, { rows }] = await Promise.all([
    worker.embed(query, "query", signal),
    pool.query<{ id: string }>("select id from memory_bge_base_v15 where id = any($1)", [Array.from(new Set(ids))]),
  ]);
  signal.throwIfAborted();
  const indexed = new Set(rows.map(({ id }) => id));
  const missing = ids.flatMap((id, i) => (indexed.has(id) ? [] : [{ id, text: passages[i]! }]));
  if (missing.length) {
    // A new or edited note: index it now, never on the response path.
    const fill = backfill(missing.slice(0, SLICE), Date.now() + 5_000);
    waitUntil(fill.catch(() => console.warn("memory_bge fill failed")));
    console.log("memory_bge", { missing: missing.length, indexed: indexed.size });
    if (indexed.size < MIN_COVERAGE * new Set(ids).size) return null;
  }
  const near = await pool.query<{ id: string; score: number }>(
    `select id, 1 - (embedding <=> $1::vector) as score from memory_bge_base_v15
     where id = any($2) order by embedding <=> $1::vector limit 40`,
    [JSON.stringify(vector), ids],
  );
  const scores = new Map(near.rows.map(({ id, score }) => [id, score]));
  return ids.map((id) => scores.get(id) ?? (indexed.has(id) ? 0 : null));
}

/** Indexes every recallable note chunk BGE hasn't embedded yet, for up to `budgetMs`. Run by agent/schedules/bge-index.ts. */
export async function indexNotes(budgetMs: number) {
  if (memoryMode("slack") !== "bge") return;
  const startedAt = Date.now();
  const worker = await runtime();
  while (!worker.ready && Date.now() - startedAt < 60_000) await new Promise((resolve) => setTimeout(resolve, 200));
  if (!worker.ready) throw new Error("BGE worker didn't start");
  const repo = await import("./memory-repo.js");
  const { noteEntries, recallable } = await import("./recall.js");
  const files = (await repo.listFiles()).filter((file) => recallable(file.path));
  const entries = await noteEntries(await repo.readListed(files));
  const { missing, inserted } = await backfill(entries, startedAt + budgetMs);
  console.log("memory_bge_index " + JSON.stringify({ chunks: entries.length, missing, inserted, ms: Date.now() - startedAt }));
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
