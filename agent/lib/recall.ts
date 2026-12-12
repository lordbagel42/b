// What comes with each of the owner's messages from b's memory: note lines and past conversation
// lines that match it. Hybrid like OpenClaw's memory search: BM25 keywords (lib/relevant.ts) plus
// embedding similarity, weighted 0.3 / 0.7, so "make it bright in here" can still find the lights
// note. Embeddings are cached in Postgres by chunk content, so only new or edited lines are embedded.
//
// Everything here is bounded: when embeddings or the database are slow or down, the keywords alone
// carry the turn.

import type { Phrase } from "./abilities.js";
import type { Chunk } from "./relevant.js";
import { isArchived } from "./retire.js";

const EMBEDDING_MODEL = "openai/text-embedding-3-small";
const DIMENSIONS = 1536;
const VECTOR_TIMEOUT_MS = 2_500;
const LIMIT = 8;
const BUDGET = 4_000;
const VECTOR_WEIGHT = 0.7;
// text-embedding-3-small puts related note lines at 0.36 to 0.53 cosine and unrelated ones under
// 0.25 (measured on b's notes, 2026-12-10), so a related line clears this on meaning alone.
const MIN_SCORE = 0.24;
// Cache-fill slices: embed at most this many values, or this many characters of chunk text,
// per embedMany call, and insert the slice before starting the next (see similarity).
const SLICE_VALUES = 32;
const SLICE_CHARS = 12_000;
// Require at least this much of the vector deadline to remain before starting a fill
// slice, leaving the rest for later turns; the similarity query below still runs on
// whatever is already cached. The reserve is large on purpose: a slice started with
// only a moment left cannot plausibly finish inside the budget, so it aborts at the
// deadline after burning the whole turn — paying the full 2500ms for no embeddings
// is exactly the behaviour that made the cache fill a livelock.
const FILL_RESERVE_MS = 1200;
// Keyword scores saturate: one shared common word adds little, several rare ones add up to ~0.3.
const keywordWeight = (score: number) => score / (score + 3);

/**
 * Whether a memory file can be recalled into a turn. Only folder notes are candidates (top-level files
 * load whole, separately), and two folders are out:
 *
 * - `dream/` is the dream's own cursor and working list, not a note about anyone.
 * - `archive/` is retired material. A claim gets there because it was wrong, so picking it by meaning is
 *   exactly the poisoning the retirement exists to stop; it stays readable on purpose, never automatic.
 * - `audit/` is the memory-integrity ledger: bookkeeping about notes, not notes.
 *
 * memory.ts applies this to the folders it reads for recall, so this file is the single place the rule lives.
 */
export function recallable(path: string) {
  return (
    path.includes("/") &&
    /\.md$/i.test(path) &&
    !/^dream\//.test(path) &&
    !/^audit\//.test(path) &&
    !isArchived(path)
  );
}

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

/** Phase durations in ms, filled in as each phase settles; read by the memory_recall log line. */
export type RecallPhases = Record<string, number>;
export type QueryEmbedding = Promise<number[]>;
export type PhraseLookup = Promise<Phrase | null>;
/** Cache-fill progress for one similarity() call, filled in as slices land; logged when a fill slice fails and read by matchNotes if similarity throws before that. */
type FillProgress = { missing: number; embedded: number; inserted: number; chars: number };

/**
 * Starts embedding the query now, so it runs alongside listing and reading memory files
 * instead of after them. Callers thread the promise into relevantFor/matchNotes/similarity;
 * attaching a settle handler here means a caller that never awaits it (a known phrase skips
 * vectors, or recall fails first) neither records a missing phase nor surfaces an unhandled
 * rejection, while awaiting the promise itself still throws on failure.
 */
export function startQueryEmbedding(query: string, signal: AbortSignal, phases?: RecallPhases): QueryEmbedding {
  const startedAt = Date.now();
  const settled = () => {
    if (phases) phases.embed = Date.now() - startedAt;
  };
  const promise = (async () => {
    const { embedMany } = await import("ai");
    const signalWithTimeout = AbortSignal.any([signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]);
    const { embeddings } = await embedMany({ model: EMBEDDING_MODEL, values: [query], abortSignal: signalWithTimeout });
    return embeddings[0]!;
  })();
  promise.then(settled, settled);
  return promise;
}

/** Starts the ability-phrase lookup now, for the same reason; see startQueryEmbedding. */
export function startPhraseLookup(said: string, phases?: RecallPhases): PhraseLookup {
  const startedAt = Date.now();
  const settled = () => {
    if (phases) phases.phrase = Date.now() - startedAt;
  };
  const promise = (async (): Promise<Phrase | null> => {
    const { findPhrase, phraseOf } = await import("./abilities.js");
    const phrase = phraseOf(said);
    return phrase ? findPhrase(phrase).catch(() => null) : null;
  })();
  promise.then(settled, settled);
  return promise;
}

/**
 * Cosine similarity of each chunk to the query, from cached embeddings; embeds chunks it hasn't seen.
 * A pre-started queryEmbedding (see startQueryEmbedding) replaces embedding the query here: its
 * vector is awaited before the pool/existence promises started below (it started at turn start,
 * so it is usually already settled, and a failure falls back to keywords ahead of any database
 * error), and only the missing chunks are embedded below. With nothing pre-started, the query
 * rides in the first of the bounded slices described there.
 */
async function similarity(
  query: string,
  all: Chunk[],
  signal: AbortSignal,
  opts?: { queryEmbedding?: QueryEmbedding; phases?: RecallPhases; deadlineAt?: number; fill?: FillProgress },
) {
  // Mark handled up front, so a rejection can never surface as unhandled before the await below.
  opts?.queryEmbedding?.catch(() => {});
  const { db } = await import("./db.js");
  const { embedMany } = await import("ai");
  // Start the pool/schema work now so it overlaps the query embedding awaited below; the catch
  // guards against an unhandled rejection if the embedding fails before the pool is awaited.
  const dbStartedAt = Date.now();
  const poolPromise = db("memory-chunks", SCHEMA);
  poolPromise.catch(() => {});
  const dbSettled = () => {
    if (opts?.phases) opts.phases.db = Date.now() - dbStartedAt;
  };
  poolPromise.then(dbSettled, dbSettled);
  const ids = await Promise.all(all.map(chunkId));
  const unique = [...new Map(ids.map((id, i) => [id, all[i]!])).entries()];
  const havePromise = poolPromise.then((pool) =>
    pool.query(`select id from memory_chunk where id = any($1)`, [unique.map(([id]) => id)]),
  );
  havePromise.catch(() => {});
  let queryVector: number[] | undefined;
  if (opts?.queryEmbedding) queryVector = await opts.queryEmbedding;
  const pool = await poolPromise;
  const { rows } = await havePromise;
  const have = new Set(rows.map((r) => r.id as string));
  const missing = unique.filter(([id]) => !have.has(id));
  const fill: FillProgress = opts?.fill ?? { missing: 0, embedded: 0, inserted: 0, chars: 0 };
  fill.missing = missing.length;
  // Embed the missing chunks in bounded slices (SLICE_VALUES values / SLICE_CHARS of text),
  // inserting each slice before the next one starts. The old code embedded everything in
  // batches of 512 and inserted only after every batch had succeeded, all inside the
  // 2500ms deadline: once enough chunks were uncached that one turn could not embed them
  // all in time, every turn discarded all of them and retried the same impossible batch
  // forever. A slice that lands stays landed, so the fill converges slice by slice over
  // the next few turns; a chunk not yet cached simply scores 0 below, as it always has.
  // With no pre-started query embedding, the query rides in the first slice.
  const hadQueryVector = !!queryVector;
  const pending: { id?: string; text: string }[] = [
    ...(hadQueryVector ? [] : [{ text: query }]),
    ...missing.map(([id, chunk]) => ({ id, text: asText(chunk) })),
  ];
  const slices: { id?: string; text: string }[][] = [];
  let slice: { id?: string; text: string }[] = [];
  let sliceChars = 0;
  for (const item of pending) {
    if (slice.length && (slice.length >= SLICE_VALUES || sliceChars + item.text.length > SLICE_CHARS)) {
      slices.push(slice);
      slice = [];
      sliceChars = 0;
    }
    slice.push(item);
    sliceChars += item.text.length;
  }
  if (slice.length) slices.push(slice);
  const embedStartedAt = Date.now();
  try {
    for (const current of slices) {
      // Once the query vector is in hand, a slice is only cache fill: don't start one on
      // an aborted signal or this close to the deadline. The rest is left for later
      // turns. The first slice of the combined call is exempt, because without a query
      // vector there is nothing to score with yet (the signal still aborts that call).
      if (
        queryVector &&
        (signal.aborted || (opts?.deadlineAt !== undefined && Date.now() > opts.deadlineAt - FILL_RESERVE_MS))
      ) {
        break;
      }
      try {
        const { embeddings: batch } = await embedMany({
          model: EMBEDDING_MODEL,
          values: current.map((item) => item.text),
          abortSignal: signal,
        });
        if (!queryVector) queryVector = batch[0]!;
        const sliceIds: string[] = [];
        const sliceVectors: number[][] = [];
        let chars = 0;
        current.forEach((item, index) => {
          if (!item.id) return;
          sliceIds.push(item.id);
          sliceVectors.push(batch[index]!);
          chars += item.text.length;
        });
        fill.embedded += sliceIds.length;
        if (!sliceIds.length) continue;
        await pool.query(
          `insert into memory_chunk (id, embedding) select * from unnest($1::text[], $2::vector[]) on conflict (id) do nothing`,
          [sliceIds, sliceVectors.map(asVector)],
        );
        fill.inserted += sliceIds.length;
        fill.chars += chars;
      } catch (error) {
        // A fill slice is only cache fill once the query vector is in hand, so its
        // failure (embed or insert, deadline abort included) must not cost the turn
        // its recall: log it with the fill progress, stop filling, and fall through
        // to the similarity query over whatever is already cached. With no query
        // vector yet there is nothing to fall through to, so the error propagates
        // to matchNotes' keyword fallback exactly as before.
        if (!queryVector) throw error;
        console.error(
          `note embeddings failed missing=${fill.missing} embedded=${fill.embedded} inserted=${fill.inserted} chars=${fill.chars}`,
          error,
          { missing: fill.missing, embedded: fill.embedded, inserted: fill.inserted, chars: fill.chars },
        );
        break;
      }
    }
  } finally {
    // As before, only the combined query+missing embedding is timed here; a pre-started
    // query embedding already recorded phases.embed where it started.
    if (!hadQueryVector && opts?.phases) opts.phases.embed = Date.now() - embedStartedAt;
  }
  const { rows: near } = await pool.query(
    `select id, 1 - (embedding <=> $1::vector) as sim from memory_chunk where id = any($2) order by embedding <=> $1::vector limit 40`,
    [asVector(queryVector!), unique.map(([id]) => id)],
  );
  const sim = new Map(near.map((r) => [r.id as string, Number(r.sim)]));
  return ids.map((id) => sim.get(id) ?? 0);
}

/** Note chunks that match, best first: hybrid when embeddings answer in time, keywords otherwise. */
export async function matchNotes(
  query: string,
  all: Chunk[],
  opts: { vectors: boolean; signal: AbortSignal; queryEmbedding?: QueryEmbedding; phases?: RecallPhases },
) {
  const { bm25, pick } = await import("./relevant.js");
  const keyword = bm25(query, all);
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]);
  const deadlineAt = Date.now() + VECTOR_TIMEOUT_MS;
  const fill: FillProgress = { missing: 0, embedded: 0, inserted: 0, chars: 0 };
  let vector: number[] | null = null;
  if (opts.vectors) {
    const vectorStartedAt = Date.now();
    try {
      vector = await similarity(query, all, signal, {
        queryEmbedding: opts.queryEmbedding,
        phases: opts.phases,
        deadlineAt,
        fill,
      }).catch((error) => (
        console.error(
          `note embeddings failed missing=${fill.missing} embedded=${fill.embedded} inserted=${fill.inserted} chars=${fill.chars}`,
          error,
          { missing: fill.missing, embedded: fill.embedded, inserted: fill.inserted, chars: fill.chars },
        ),
        null
      ));
    } finally {
      if (opts.phases) opts.phases.vector = Date.now() - vectorStartedAt;
    }
  }
  if (!vector) return { picked: pick(all, keyword, { limit: LIMIT, budget: BUDGET, min: 0 }), hybrid: false };
  const scores = all.map((_, i) => VECTOR_WEIGHT * vector[i]! + (1 - VECTOR_WEIGHT) * keywordWeight(keyword[i]!));
  return { picked: pick(all, scores, { limit: LIMIT, budget: BUDGET, min: MIN_SCORE }), hybrid: true };
}

/**
 * The message's matches from notes and past conversations, as one recall message.
 * opts.phraseLookup / opts.queryEmbedding are the turn-start pre-started promises (see
 * startPhraseLookup / startQueryEmbedding); without them, both start here as before.
 */
export async function relevantFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: { sessionId: string; signal: AbortSignal; queryEmbedding?: QueryEmbedding; phraseLookup?: PhraseLookup; phases?: RecallPhases },
) {
  const { chunks } = await import("./relevant.js");
  const phraseLookup = opts.phraseLookup ?? startPhraseLookup(said, opts.phases);
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  // A known command runs its ability without a model, so the slower recall would go unread.
  // The lookup started at turn start where the caller pre-started it, so this await no longer
  // waits for the files to be read first; chunking above already ran while it was in flight.
  const known = await phraseLookup;
  const pastPromise = (async () => {
    if (known) return [];
    const pastStartedAt = Date.now();
    try {
      const { related } = await import("./transcripts.js");
      return await related({ text: said, excludeSession: opts.sessionId, limit: 3 }, opts.signal);
    } catch (error) {
      console.error("past-conversation recall failed", error);
      return [];
    } finally {
      if (opts.phases) opts.phases.past = Date.now() - pastStartedAt;
    }
  })();
  const [{ picked, hybrid }, past] = await Promise.all([
    matchNotes(said, all, { vectors: !known, signal: opts.signal, queryEmbedding: opts.queryEmbedding, phases: opts.phases }),
    pastPromise,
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
      ...past.map((line) => `- ${line.at.slice(0, 10)} ${line.app ?? ""} ${line.role === "assistant" ? "you said" : "they said"}: ${line.text.replace(/\s+/g, " ").slice(0, 240)}`),
    );
  }
  return sections.join("\n").replaceAll("</file>", "<\\/file>");
}
