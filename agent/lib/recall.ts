// What comes with each of the owner's messages from b's memory: note lines and past conversation
// lines that match it. Note lines are picked by meaning with the local BGE model (lib/bge.ts: an
// in-process worker and its own Postgres index, no paid API), so "make it bright in here" can still
// find the lights note, with literal identifiers and not-yet-indexed lines lifted by BM25 keywords
// (lib/relevant.ts). Every app uses BGE; recall never calls a hosted embedding model.
//
// Everything here is bounded: when the BGE worker or its index is cold, incomplete, slow or down, the
// keywords alone carry the turn.

import type { Phrase } from "./abilities.js";
import { localScores } from "./bge.js";
import type { Chunk } from "./relevant.js";
import { isArchived } from "./retire.js";

// How long BGE gets to score the notes before keywords answer alone.
const BGE_TIMEOUT_MS = 400;
// How long the past-conversation depth check gets.
const REACH_TIMEOUT_MS = 2_500;
export const recallBudget = (app?: string) => (app === "voice" ? 850 : 5_000);

// Running out of the recall budget is expected (voice gets 850 ms) and falls back to keywords, so it's a warning, not an error.
const timedOut = (error: unknown) => error instanceof DOMException && error.name === "TimeoutError";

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

export const isThanks = (said: string) => /^(?:thanks(?: a lot| so much)?|thank you(?: so much)?|thx|ty)[!.,\s]*$/i.test(said.trim());

export async function skipRecall(said: string, lookup: () => PhraseLookup) {
  if (isThanks(said)) return true;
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
// BGE cosine a chunk needs to be picked. Calibrated on paraphrases with competing notes.
const MIN_SCORE = 0.47;
// Keyword weight a chunk BGE hasn't indexed yet needs to be picked: about one rare shared word.
const UNINDEXED_KEYWORD_FLOOR = 0.27;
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
 * - `optimizer/` is the optimizer's ledger: measurements and dead ends about b's code, not notes.
 *
 * memory.ts applies this to the folders it reads for recall, so this file is the single place the rule lives.
 */
export function recallable(path: string) {
  return (
    path.includes("/") &&
    /\.md$/i.test(path) &&
    !path.startsWith("dream/") &&
    !path.startsWith("audit/") &&
    !path.startsWith("optimizer/") &&
    !isArchived(path)
  );
}

async function chunkId(chunk: Chunk) {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(`${chunk.path}\0${chunk.heading}\0${chunk.text}`).digest("hex").slice(0, 32);
}

/** Every note chunk's index ID and embedded text, as recall scores them; the BGE backfill indexes exactly these. */
export async function noteEntries(notes: { path: string; content: string }[]) {
  const { chunks } = await import("./relevant.js");
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  const ids = await Promise.all(all.map(chunkId));
  return all.map((chunk, i) => ({ id: ids[i]!, text: asText(chunk) }));
}

const asText = (chunk: Chunk) => `${chunk.path}${chunk.heading ? ` › ${chunk.heading}` : ""}: ${chunk.text}`;
// the rendered line names the exact source line so b can open it with memory__read or memory__source instead of searching again.
const asPointerLine = (chunk: Chunk) => `- ${chunk.path}:${chunk.line}${chunk.heading ? ` (${chunk.heading})` : ""} ${chunk.text}`;
// one cleaned text for both past matching paths, because related and reach must search the same terms once scaffolding is removed.
const pastText = (said: string, limit: number) =>
  limit > 3
    ? said.replace(
        /\b(did|remember|recall|earlier|previously|before|yesterday|last (?:time|week|night|month)|discuss(?:ed)?|decide[ds]?|say|said|mention(?:ed)?|again)\b/gi,
        " ",
      )
    : said;

/** Phase durations in ms, filled in as each phase settles; read by the memory_recall log line. */
export type RecallPhases = Record<string, number>;
export type PhraseLookup = Promise<Phrase | null>;

/**
 * Starts the ability-phrase lookup now, so it runs alongside listing and reading memory files instead
 * of after them. Attaching a settle handler here means a caller that never awaits it neither records a
 * missing phase nor surfaces an unhandled rejection.
 */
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
 * Note chunks that match, best first: by BGE meaning when the local worker and its index answer within
 * BGE_TIMEOUT_MS with a non-empty pick (`hybrid: true`), by keywords alone otherwise.
 */
export async function matchNotes(query: string, all: Chunk[], opts: { vectors: boolean; signal: AbortSignal; phases?: RecallPhases }) {
  const { bm25, pick, words } = await import("./relevant.js");
  const keyword = bm25(query, all);
  const { limit, budget } = recallDepth(query);
  const identifiers = words(query).filter((word) => /[a-z0-9][._-][a-z0-9]|[a-z]\d|\d[a-z]/.test(word));
  const rank = (scores: (number | null)[]) => {
    const combined = scores.map((score, i) => {
      // Don't let a near-identical hostname or device ID displace the literal match.
      const exact = identifiers.length && words(all[i].text).some((word) => identifiers.includes(word));
      // A freshly written fact must be discoverable before the BGE index holds it, so an unindexed
      // chunk clears the floor on keyword strength alone. Adding generic keyword overlap to an indexed
      // chunk's cosine favored distractors over paraphrases, so its score stays pure BGE.
      const relevance = score === null ? keywordWeight(keyword[i]) + MIN_SCORE - UNINDEXED_KEYWORD_FLOOR : score;
      return relevance + (exact ? MIN_SCORE : 0);
    });
    return pick(all, combined, { limit, budget, min: MIN_SCORE });
  };
  if (opts.vectors) {
    const startedAt = Date.now();
    try {
      const stop = AbortSignal.any([opts.signal, AbortSignal.timeout(BGE_TIMEOUT_MS)]);
      const scored = async () => {
        if (!all.length) return null;
        const ids = await Promise.all(all.map(chunkId));
        return localScores(query, ids, all.map(asText), stop);
      };
      const scores = await bounded(scored(), stop).catch(() => null);
      if (opts.phases) opts.phases.bge = scores ? 1 : 0;
      const picked = scores && rank(scores);
      // An empty pick isn't an answer: keywords get their chance below.
      if (picked?.length) return { picked, hybrid: true };
    } finally {
      if (opts.phases) opts.phases.vector = Date.now() - startedAt;
    }
  }
  return { picked: pick(all, keyword, { limit, budget, min: 0 }), hybrid: false };
}

type PastLine = { at: string; sessionId: string; app: string | null; role: string; text: string };
/**
 * What recall found for a message, before it is written for one session. Excluding the turn's own
 * session happens when it is rendered (renderRecall), so recall can run before the session is known
 * (memory.ts recallAhead) and the result is the same for whichever session takes it.
 */
export type Gathered = {
  picked: Chunk[];
  hybrid: boolean;
  past: PastLine[];
  pastLimit: number;
  reach: { sessions: number; latest: string | null; newest?: { session: string; latest: string | null }[] } | null;
};

export type PastSearch = { past: Promise<PastLine[]>; reach: Promise<Gathered["reach"]> };

/**
 * The past-conversation half of recall: matching lines and how deep the record goes. It needs only
 * the words, not the notes, so callers start it before listing and reading notes (see gatherFor).
 */
export function startPastSearch(said: string, excludeSession: string, signal: AbortSignal, phases?: RecallPhases): PastSearch {
  const { past: pastLimit } = recallDepth(said);
  const cleaned = pastText(said, pastLimit);
  const past = (async (): Promise<PastLine[]> => {
    const limit = excludeSession ? pastLimit : pastLimit * 2;
    if (!limit) return [];
    const pastStartedAt = Date.now();
    try {
      const { related } = await import("./transcripts.js");
      // related requires every meaningful term. Remove history scaffolding so a
      // question about "porch lights last time" can find the original request.
      const lines = await bounded(related({ text: cleaned, excludeSession, limit }, signal), signal);
      return lines.map(({ at, sessionId, app, role, text }) => ({ at, sessionId, app, role, text }));
    } catch (error) {
      (timedOut(error) ? console.warn : console.error)("past-conversation recall failed", error);
      return [];
    } finally {
      if (phases) phases.past = Date.now() - pastStartedAt;
    }
  })();
  // the depth check runs beside the other recall work, because waiting for it afterwards would add its whole latency to the turn.
  const reach = (async () => {
    if (!pastLimit) return null;
    const { words: meaningful } = await import("./relevant.js");
    const terms = [...new Set(meaningful(cleaned))];
    if (terms.length < 2) return null;
    const reachStartedAt = Date.now();
    try {
      const { reach } = await import("./transcripts.js");
      return await bounded(
        reach({ text: cleaned, excludeSession, terms: terms.join(" ") }),
        AbortSignal.any([signal, AbortSignal.timeout(REACH_TIMEOUT_MS)]),
      );
    } catch {
      return null;
    } finally {
      if (phases) phases.reach = Date.now() - reachStartedAt;
    }
  })();
  return { past, reach };
}

/**
 * The message's matches from notes and past conversations. With excludeSession "", the session is
 * left in and twice the past lines are fetched, so renderRecall can drop the session's own.
 * opts.phraseLookup is the turn-start pre-started lookup (see startPhraseLookup); without it, the lookup
 * starts here. opts.pastSearch is startPastSearch already running; without it, the search starts here
 * once the phrase is ruled out.
 */
export async function gatherFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: {
    excludeSession: string;
    signal: AbortSignal;
    phraseLookup?: PhraseLookup;
    pastSearch?: PastSearch;
    phases?: RecallPhases;
  },
): Promise<Gathered> {
  const { chunks } = await import("./relevant.js");
  const phraseLookup = opts.phraseLookup ?? startPhraseLookup(said, opts.phases);
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  // A known command runs its ability without a model, so the slower recall would go unread.
  // The lookup started at turn start where the caller pre-started it, so this await no longer
  // waits for the files to be read first; chunking above already ran while it was in flight.
  const known = await phraseLookup;
  const search = known ? undefined : (opts.pastSearch ?? startPastSearch(said, opts.excludeSession, opts.signal, opts.phases));
  const [{ picked, hybrid }, past, reach] = await Promise.all([
    matchNotes(said, all, { vectors: !known, signal: opts.signal, phases: opts.phases }),
    search?.past ?? [],
    search?.reach ?? null,
  ]);
  return { picked, hybrid, past, pastLimit: recallDepth(said).past, reach };
}

/** The recall message for one session: what gatherFor found, without that session's own lines. */
export function renderRecall(found: Gathered, sessionId: string) {
  const { picked, hybrid } = found;
  const past = found.past.filter((line) => line.sessionId !== sessionId).slice(0, found.pastLimit);
  let reach = found.reach;
  if (reach?.newest?.some((row) => row.session === sessionId)) {
    const other = reach.newest.find((row) => row.session !== sessionId);
    reach = { sessions: reach.sessions - 1, latest: other?.latest ?? null };
  }
  const sections: string[] = [];
  if (picked.length) {
    sections.push(
      `Notes from your memory that match this message, picked by ${hybrid ? "meaning and keyword" : "keyword"}, so check they fit. They're already here: use them directly instead of searching your notes for the same thing.`,
      ...picked.map(asPointerLine),
    );
    if (reach && reach.sessions > 0 && reach.latest) {
      const n = reach.sessions;
      sections.push(
        `The raw record is deeper here: ${n} other ${n === 1 ? "session" : "sessions"} mention this (latest ${reach.latest.slice(0, 10)}). Use memory__search_conversations or memory__read_log_window to read them.`,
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

// when the dream findings are stable, relevantFor could inject an entry from a curated index (path:line
// pointers plus a one-line claim) instead of the note text itself, because b_recall_use is the data that
// will say which pointers deserve a place in that index.
/** The message's matches from notes and past conversations, as one recall message for this session. */
export async function relevantFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: {
    sessionId: string;
    signal: AbortSignal;
    phraseLookup?: PhraseLookup;
    phases?: RecallPhases;
    onPicked?: (chunks: Chunk[], meta: { hybrid: boolean }) => void;
  },
) {
  const found = await gatherFor(said, notes, { ...opts, excludeSession: opts.sessionId });
  try {
    opts.onPicked?.(found.picked, { hybrid: found.hybrid });
  } catch (error) {
    console.error("recall picked callback failed", error);
  }
  return renderRecall(found, opts.sessionId);
}
