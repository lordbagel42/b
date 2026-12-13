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
export const recallBudget = (app?: string) => (app === "voice" ? 850 : 5_000);

// A signal alone can't interrupt a pool wait or a client that ignores cancellation.
export async function bounded<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([cancelled, task]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function skipRecall(said: string, lookup: () => PhraseLookup) {
  if (/^(?:thanks(?: a lot| so much)?|thank you(?: so much)?|thx|ty)[!.,\s]*$/i.test(said.trim())) return true;
  return !!(await bounded(lookup(), AbortSignal.timeout(150)).catch(() => null));
}

// Keep a command's device/ability notes, but don't replay unrelated conversations.
// References to earlier work win over the command verb ("set it like last time").
export function recallDepth(query: string) {
  const contextual =
    /\b(earlier|before|previous(?:ly)?|last|yesterday|ago|history|historical|remember|recall|discussed|decided|said|mentioned|agreed|context|continue|resume|again|same|usual|left off|did (?:we|i|you)|that|those|them|it)\b/i;
  const command =
    /^(?:(?:please|hey b|can you|could you)\s+)*(?:turn|switch|set|open|close|play|pause|stop|start|mute|unmute|dim|lock|unlock|send|run|check)\b/i;
  if (contextual.test(query)) return { limit: 12, budget: 6_000, past: 8 };
  if (query.length <= 100 && command.test(query.trim())) return { limit: 4, budget: 2_000, past: 0 };
  return { limit: 8, budget: 4_000, past: 3 };
}
const VECTOR_WEIGHT = 0.7;
// text-embedding-3-small puts related note lines at 0.36 to 0.53 cosine and unrelated ones under
// 0.25 (measured on b's notes, 2026-12-10), so a related line clears this on meaning alone.
const MIN_SCORE = 0.24;
// Cache-fill slices: embed at most this many values, or this many characters of chunk text,
// per embedMany call, and insert the slice before starting the next (see similarity).
const SLICE_VALUES = 32;
const SLICE_CHARS = 12_000;
// The background fill runs while the model call streams, after this turn has scored from
// the cache, so it cannot use the turn signal (tied to the turn and its 2500ms vector
// deadline). It gets its own generous timeout instead and is fire and forget.
const FILL_TIMEOUT_MS = 15_000;
// Require at least this much of the vector deadline to remain before starting a fill
// slice, leaving the rest for later turns; the similarity query below still runs on
// whatever is already cached. The reserve is large on purpose: a slice started with
// only a moment left cannot plausibly finish inside the budget, so it aborts at the
// deadline after burning the whole turn, paying the full 2500ms for no embeddings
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
  return path.includes("/") && /\.md$/i.test(path) && !path.startsWith("dream/") && !path.startsWith("audit/") && !isArchived(path);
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
// the rendered line names the exact source line so b can open it with memory__read or memory__source instead of searching again.
const asPointerLine = (chunk: Chunk) =>
  `- ${chunk.path}:${chunk.line}${chunk.heading ? ` (${chunk.heading})` : ""} ${chunk.text}`;
// one cleaned text for both past matching paths, because related and reach must search the same terms once scaffolding is removed.
const pastText = (said: string, limit: number) =>
  limit > 3
    ? said.replace(
        /\b(did|remember|recall|earlier|previously|before|yesterday|last (?:time|week|night|month)|discuss(?:ed)?|decide[ds]?|say|said|mention(?:ed)?|again)\b/gi,
        " ",
      )
    : said;
// Round to 6 decimals: full precision numbers make a 1536 dim vector about 12 KB of text,
// so a slice insert carries hundreds of KB of parameter. The column is float4 (about 7
// significant digits) and MIN_SCORE is 0.24, so this loses nothing in practice.
const asVector = (values: number[]) => `[${values.map((value) => value.toFixed(6)).join(",")}]`;

/** Phase durations in ms, filled in as each phase settles; read by the memory_recall log line. */
export type RecallPhases = Record<string, number>;
export type QueryEmbedding = Promise<number[]>;
export type PhraseLookup = Promise<Phrase | null>;
/** Cache-fill progress for one similarity() call, filled in as slices land; logged when a fill slice fails and read by matchNotes if similarity throws before that. The background slice updates the same progress, so its memory_fill line counts the whole turn's fill. */
type FillProgress = { missing: number; embedded: number; inserted: number; chars: number };
type PendingSlice = { id?: string; text: string }[];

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
 * error). With a query vector in hand, scores come from the cache alone and one bounded fill
 * slice runs in the background after scoring, so the turn never waits for the fill. With
 * nothing pre-started, the query rides in the first slice, so that slice is still awaited
 * (it produces the query vector) and the next slice becomes the background fill.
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
  const havePromise = poolPromise.then((pool) => pool.query(`select id from memory_chunk where id = any($1)`, [unique.map(([id]) => id)]));
  havePromise.catch(() => {});
  let queryVector: number[] | undefined;
  if (opts?.queryEmbedding) queryVector = await opts.queryEmbedding;
  const pool = await poolPromise;
  const { rows } = await havePromise;
  const have = new Set(rows.map((r) => r.id as string));
  const missing = unique.filter(([id]) => !have.has(id));
  const fill: FillProgress = opts?.fill ?? { missing: 0, embedded: 0, inserted: 0, chars: 0 };
  fill.missing = missing.length;
  // Embed missing chunks in bounded slices (SLICE_VALUES values / SLICE_CHARS of text),
  // inserting each slice before any next one starts. A slice that lands stays landed, so
  // the fill converges slice by slice over later turns; a chunk not yet cached scores 0.
  // With no pre-started query embedding, the query rides in the first slice.
  const hadQueryVector = !!queryVector;
  const pending: PendingSlice = [
    ...(hadQueryVector ? [] : [{ text: query }]),
    ...missing.map(([id, chunk]) => ({ id, text: asText(chunk) })),
  ];
  const slices: PendingSlice[] = [];
  let slice: PendingSlice = [];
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
  // Embed one slice and insert its chunk vectors; the caller decides whether that slice
  // is awaited to produce the query vector or run in the background as pure cache fill.
  const embedSlice = async (current: PendingSlice, sliceSignal: AbortSignal, progress: FillProgress) => {
    const { embeddings: batch } = await embedMany({
      model: EMBEDDING_MODEL,
      values: current.map((item) => item.text),
      abortSignal: sliceSignal,
    });
    const sliceIds: string[] = [];
    const sliceVectors: number[][] = [];
    let chars = 0;
    current.forEach((item, index) => {
      if (!item.id) return;
      sliceIds.push(item.id);
      sliceVectors.push(batch[index]!);
      chars += item.text.length;
    });
    progress.embedded += sliceIds.length;
    if (sliceIds.length) {
      await pool.query(
        `insert into memory_chunk (id, embedding) select * from unnest($1::text[], $2::vector[]) on conflict (id) do nothing`,
        [sliceIds, sliceVectors.map(asVector)],
      );
      progress.inserted += sliceIds.length;
      progress.chars += chars;
    }
    return batch;
  };
  // Start one background fill slice without awaiting it, so it lands while the model call
  // streams instead of holding up the scores above. Its own timeout replaces the turn
  // signal, which dies with the turn, and a failure only loses this slice: the turn has
  // already scored from the cache. One slice per turn keeps spend per turn bounded, and
  // the memory_fill lines are how convergence (or its absence) shows up in the logs.
  const startBackgroundFill = (current: PendingSlice) => {
    const startedAt = Date.now();
    void (async () => {
      try {
        await embedSlice(current, AbortSignal.timeout(FILL_TIMEOUT_MS), fill);
        console.log("memory_fill " + JSON.stringify({ missing: fill.missing, inserted: fill.inserted, ms: Date.now() - startedAt }));
      } catch (error) {
        console.error(
          `memory_fill failed missing=${fill.missing} inserted=${fill.inserted} chars=${fill.chars} ms=${Date.now() - startedAt}`,
          error,
          { missing: fill.missing, embedded: fill.embedded, inserted: fill.inserted, chars: fill.chars },
        );
      }
    })().catch(() => {});
  };
  // With a query vector in hand no slice is awaited: scores below come from the cache
  // alone, and the first missing slice becomes the background fill after scoring. Without
  // one, the first slice is exempt from the reserve below and still awaited exactly as
  // before, because it produces the query vector (the signal still aborts that call);
  // its failure propagates, since there is nothing to fall through to yet.
  if (!hadQueryVector && slices.length) {
    const embedStartedAt = Date.now();
    try {
      const batch = await embedSlice(slices[0]!, signal, fill);
      queryVector = batch[0]!;
    } finally {
      // As before, only the combined query+missing embedding is timed here; a pre-started
      // query embedding already recorded phases.embed where it started.
      if (opts?.phases) opts.phases.embed = Date.now() - embedStartedAt;
    }
  }
  const { rows: near } = await pool.query(
    `select id, 1 - (embedding <=> $1::vector) as sim from memory_chunk where id = any($2) order by embedding <=> $1::vector limit 40`,
    [asVector(queryVector!), unique.map(([id]) => id)],
  );
  const sim = new Map(near.map((r) => [r.id as string, Number(r.sim)]));
  const scores = ids.map((id) => sim.get(id) ?? 0);
  // Scoring is done, so starting the background slice now cannot change these scores: a
  // chunk it is about to embed still scored 0 this turn. On the no query vector path the
  // next slice keeps the reserve semantics it had in the loop (not started on an aborted
  // signal or this close to the deadline); the background slice itself never sees the
  // turn signal either way. Silent when nothing is missing, because then there is no slice.
  const backgroundSlice = slices[hadQueryVector ? 0 : 1];
  const reserveBlocks = !hadQueryVector && opts?.deadlineAt !== undefined && Date.now() > opts.deadlineAt - FILL_RESERVE_MS;
  // Start only once the caller has accepted the scores, outside its cancellation race.
  const background = backgroundSlice && !reserveBlocks ? () => startBackgroundFill(backgroundSlice) : undefined;
  return { scores, background };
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
      const result = await bounded(
        similarity(query, all, signal, {
          queryEmbedding: opts.queryEmbedding,
          phases: opts.phases,
          deadlineAt,
          fill,
        }),
        signal,
      ).catch(
        (error) => (
          console.error(
            `note embeddings failed missing=${fill.missing} embedded=${fill.embedded} inserted=${fill.inserted} chars=${fill.chars}`,
            error,
            { missing: fill.missing, embedded: fill.embedded, inserted: fill.inserted, chars: fill.chars },
          ),
          null
        ),
      );
      vector = result?.scores ?? null;
      result?.background?.();
    } finally {
      if (opts.phases) opts.phases.vector = Date.now() - vectorStartedAt;
    }
  }
  const { limit, budget } = recallDepth(query);
  if (!vector) return { picked: pick(all, keyword, { limit, budget, min: 0 }), hybrid: false };
  const scores = all.map((_, i) => VECTOR_WEIGHT * vector[i]! + (1 - VECTOR_WEIGHT) * keywordWeight(keyword[i]!));
  return { picked: pick(all, scores, { limit, budget, min: MIN_SCORE }), hybrid: true };
}

// when the dream findings are stable, relevantFor could inject an entry from a curated index (path:line
// pointers plus a one-line claim) instead of the note text itself, because b_recall_use is the data that
// will say which pointers deserve a place in that index.
/**
 * The message's matches from notes and past conversations, as one recall message.
 * opts.phraseLookup / opts.queryEmbedding are the turn-start pre-started promises (see
 * startPhraseLookup / startQueryEmbedding); without them, both start here as before.
 */
export async function relevantFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: {
    sessionId: string;
    signal: AbortSignal;
    queryEmbedding?: QueryEmbedding;
    phraseLookup?: PhraseLookup;
    phases?: RecallPhases;
    onPicked?: (chunks: Chunk[], meta: { hybrid: boolean }) => void;
  },
) {
  const { chunks, words: meaningful } = await import("./relevant.js");
  const phraseLookup = opts.phraseLookup ?? startPhraseLookup(said, opts.phases);
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  // A known command runs its ability without a model, so the slower recall would go unread.
  // The lookup started at turn start where the caller pre-started it, so this await no longer
  // waits for the files to be read first; chunking above already ran while it was in flight.
  const known = await phraseLookup;
  const { past: pastLimit } = recallDepth(said);
  const cleaned = pastText(said, pastLimit);
  const pastPromise = (async () => {
    const limit = pastLimit;
    if (known || !limit) return [];
    const pastStartedAt = Date.now();
    try {
      const { related } = await import("./transcripts.js");
      // related requires every meaningful term. Remove history scaffolding so a
      // question about "porch lights last time" can find the original request.
      return await bounded(related({ text: cleaned, excludeSession: opts.sessionId, limit }, opts.signal), opts.signal);
    } catch (error) {
      console.error("past-conversation recall failed", error);
      return [];
    } finally {
      if (opts.phases) opts.phases.past = Date.now() - pastStartedAt;
    }
  })();
  // the depth check runs beside the other recall work, because waiting for it afterwards would add its whole latency to the turn.
  const reachPromise = (async () => {
    if (known || !pastLimit) return null;
    const terms = [...new Set(meaningful(cleaned))];
    if (terms.length < 2) return null;
    const reachStartedAt = Date.now();
    try {
      const { reach } = await import("./transcripts.js");
      return await bounded(
        reach({ text: cleaned, excludeSession: opts.sessionId, terms: terms.join(" ") }),
        AbortSignal.any([opts.signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]),
      );
    } catch {
      return null;
    } finally {
      if (opts.phases) opts.phases.reach = Date.now() - reachStartedAt;
    }
  })();
  const [{ picked, hybrid }, past, reachResult] = await Promise.all([
    matchNotes(said, all, { vectors: !known, signal: opts.signal, queryEmbedding: opts.queryEmbedding, phases: opts.phases }),
    pastPromise,
    reachPromise,
  ]);
  try {
    opts.onPicked?.(picked, { hybrid });
  } catch (error) {
    console.error("recall picked callback failed", error);
  }
  const sections: string[] = [];
  if (picked.length) {
    sections.push(
      `Notes from your memory that match this message, picked by ${hybrid ? "meaning and keyword" : "keyword"}, so check they fit. They're already here: use them directly instead of searching your notes for the same thing.`,
      ...picked.map(asPointerLine),
    );
    if (reachResult && reachResult.sessions > 0 && reachResult.latest) {
      const n = reachResult.sessions;
      sections.push(
        `The raw record is deeper here: ${n} other ${n === 1 ? "session" : "sessions"} mention this (latest ${reachResult.latest.slice(0, 10)}). Use memory__search_conversations or memory__read_log_window to read them.`,
      );
    }
  } else {
    sections.push("No notes outside your top-level files match this message.");
  }
  if (past.length) {
    sections.push(
      "",
      "Earlier conversations that match (the raw record; a newer line beats an older one):",
      ...past.map(
        (line) =>
          `- ${line.at.slice(0, 10)} ${line.app ?? ""} ${line.role === "assistant" ? "you said" : "they said"}: ${line.text.replace(/\s+/g, " ").slice(0, 240)}`,
      ),
    );
  }
  return sections.join("\n").replaceAll("</file>", "<\\/file>");
}
