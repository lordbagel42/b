// What comes with each of the owner's messages from b's memory: note lines and past conversation
// lines that match it. Hybrid like OpenClaw's memory search: BM25 keywords (lib/relevant.ts) plus
// embedding similarity, weighted 0.3 / 0.7, so "make it bright in here" can still find the lights
// note. Embeddings are cached in Postgres by chunk content, so only new or edited lines are embedded.
//
// Everything here is bounded: when embeddings or the database are slow or down, the keywords alone
// carry the turn.

import type { Chunk } from "./relevant.js";

const EMBEDDING_MODEL = "openai/text-embedding-3-small";
const DIMENSIONS = 1536;
const VECTOR_TIMEOUT_MS = 2_500;
const LIMIT = 8;
const BUDGET = 4_000;
const VECTOR_WEIGHT = 0.7;
// text-embedding-3-small puts related note lines at 0.36 to 0.53 cosine and unrelated ones under
// 0.25 (measured on b's notes, 2026-12-10), so a related line clears this on meaning alone.
const MIN_SCORE = 0.24;
// Keyword scores saturate: one shared common word adds little, several rare ones add up to ~0.3.
const keywordWeight = (score: number) => score / (score + 3);

const SCHEMA = `create extension if not exists vector;
create table if not exists memory_chunk (
  id text primary key,
  embedding vector(${DIMENSIONS}) not null,
  created_at timestamptz not null default now()
);`;

async function chunkId(chunk: Chunk) {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(`${chunk.path}\0${chunk.heading}\0${chunk.text}`).digest("hex").slice(0, 32);
}

const asText = (chunk: Chunk) => `${chunk.path}${chunk.heading ? ` › ${chunk.heading}` : ""}: ${chunk.text}`;
const asVector = (values: number[]) => `[${values.join(",")}]`;

/** Cosine similarity of each chunk to the query, from cached embeddings; embeds chunks it hasn't seen. */
async function similarity(query: string, all: Chunk[], signal: AbortSignal) {
  const { db } = await import("./db.js");
  const { embedMany } = await import("ai");
  const pool = await db("memory-chunks", SCHEMA);
  const ids = await Promise.all(all.map(chunkId));
  const unique = [...new Map(ids.map((id, i) => [id, all[i]!])).entries()];
  const { rows } = await pool.query(`select id from memory_chunk where id = any($1)`, [unique.map(([id]) => id)]);
  const have = new Set(rows.map((r) => r.id as string));
  const missing = unique.filter(([id]) => !have.has(id));
  // The query goes first, so one embedding call covers it and every new chunk.
  const values = [query, ...missing.map(([, chunk]) => asText(chunk))];
  const embeddings: number[][] = [];
  for (let i = 0; i < values.length; i += 512) {
    const { embeddings: batch } = await embedMany({ model: EMBEDDING_MODEL, values: values.slice(i, i + 512), abortSignal: signal });
    embeddings.push(...batch);
  }
  if (missing.length) {
    await pool.query(
      `insert into memory_chunk (id, embedding) select * from unnest($1::text[], $2::vector[]) on conflict (id) do nothing`,
      [missing.map(([id]) => id), embeddings.slice(1).map(asVector)],
    );
  }
  const { rows: near } = await pool.query(
    `select id, 1 - (embedding <=> $1::vector) as sim from memory_chunk where id = any($2) order by embedding <=> $1::vector limit 40`,
    [asVector(embeddings[0]!), unique.map(([id]) => id)],
  );
  const sim = new Map(near.map((r) => [r.id as string, Number(r.sim)]));
  return ids.map((id) => sim.get(id) ?? 0);
}

/** Note chunks that match, best first: hybrid when embeddings answer in time, keywords otherwise. */
export async function matchNotes(query: string, all: Chunk[], opts: { vectors: boolean; signal: AbortSignal }) {
  const { bm25, pick } = await import("./relevant.js");
  const keyword = bm25(query, all);
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]);
  const vector = opts.vectors
    ? await similarity(query, all, signal).catch((error) => (console.error("note embeddings failed", error), null))
    : null;
  if (!vector) return { picked: pick(all, keyword, { limit: LIMIT, budget: BUDGET, min: 0 }), hybrid: false };
  const scores = all.map((_, i) => VECTOR_WEIGHT * vector[i]! + (1 - VECTOR_WEIGHT) * keywordWeight(keyword[i]!));
  return { picked: pick(all, scores, { limit: LIMIT, budget: BUDGET, min: MIN_SCORE }), hybrid: true };
}

/** The message's matches from notes and past conversations, as one recall message. */
export async function relevantFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: { sessionId: string; signal: AbortSignal },
) {
  const { chunks } = await import("./relevant.js");
  const { findPhrase, phraseOf } = await import("./abilities.js");
  const phrase = phraseOf(said);
  // A known command runs its ability without a model, so the slower recall would go unread.
  const known = phrase ? await findPhrase(phrase).catch(() => null) : null;
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  const [{ picked, hybrid }, past] = await Promise.all([
    matchNotes(said, all, { vectors: !known, signal: opts.signal }),
    known
      ? []
      : import("./transcripts.js")
          .then(({ related }) => related({ text: said, excludeSession: opts.sessionId, limit: 3 }, opts.signal))
          .catch((error) => (console.error("past-conversation recall failed", error), [])),
  ]);
  const sections: string[] = [];
  if (picked.length) {
    sections.push(
      `Notes from your memory that match this message, picked by ${hybrid ? "meaning and keyword" : "keyword"}, so check they fit. They're already here: use them directly instead of searching your notes for the same thing.`,
      ...picked.map((chunk) => `- ${asText(chunk)}`),
    );
  } else {
    sections.push("No notes outside your top-level files match this message.");
  }
  if (past.length) {
    sections.push(
      "",
      "Earlier conversations that match (the raw record; a newer line beats an older one):",
      ...past.map((line) => `- ${line.at.slice(0, 10)} ${line.app ?? ""} ${line.role === "assistant" ? "you said" : "he said"}: ${line.text.replace(/\s+/g, " ").slice(0, 240)}`),
    );
  }
  return sections.join("\n").replaceAll("</file>", "<\\/file>");
}
