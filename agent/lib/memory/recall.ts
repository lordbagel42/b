// What comes with each of the owner's messages from b's memory: note lines and past conversation
// lines that match it. Note lines are picked by meaning with the local BGE model (lib/memory/bge.ts: an
// in-process worker and its own Postgres index, no paid API), so "make it bright in here" can still
// find the lights note, with literal identifiers and not-yet-indexed lines lifted by BM25 keywords
// (lib/memory/relevant.ts). Every app uses BGE; recall never calls a hosted embedding model.
//
// Everything here is bounded: when the BGE worker or its index is cold, incomplete, slow or down, the
// keywords alone carry the turn.
//
// The first half of this file matches and renders (matchNotes, gatherFor, renderRecall). The second
// half is one turn's recall, recallTurn: the top-level files whole, the matches, the cards of the
// people in the message (lib/memory/people-cards.ts), and the owner's latest conversation on another app.
// The memory slot (memory/memory.ts) calls it; a channel may have started it early (lib/memory/recall-ahead.ts).

import type { Phrase } from "../abilities/abilities.js";
import { localScores, warmBge } from "./bge.js";
import type { Listing } from "./memory-repo.js";
import type { Chunk } from "./relevant.js";
import { isArchived } from "./retire.js";
import { unwrapped } from "../said.js";
import type { TranscriptHit } from "./transcripts.js";
import { markRecallEnd, markRecallStart } from "../models/turn-clock.js";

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
 * relevantNotes below applies this to the folders it reads for recall, so this is the single place the rule lives.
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
 * Starts the ability-phrase lookup that decides whether a turn recalls at all (see skipRecall).
 * Attaching a settle handler here means a caller that never awaits it neither records a missing
 * phase nor surfaces an unhandled rejection.
 */
export function startPhraseLookup(said: string, phases?: RecallPhases): PhraseLookup {
  const startedAt = Date.now();
  const settled = () => {
    if (phases) phases.phrase = Date.now() - startedAt;
  };
  const promise = (async (): Promise<Phrase | null> => {
    const { findPhrase, phraseOf } = await import("../abilities/abilities.js");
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
export async function matchNotes(query: string, all: Chunk[], opts: { signal: AbortSignal; phases?: RecallPhases }) {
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
  return { picked: pick(all, keyword, { limit, budget, min: 0 }), hybrid: false };
}

type PastLine = { at: string; sessionId: string; app: string | null; role: string; text: string };
/**
 * What recall found for a message, before it is written for one session. Excluding the turn's own
 * session happens when it is rendered (renderRecall), so recall can run before the session is known
 * (lib/memory/recall-ahead.ts) and the result is the same for whichever session takes it.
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
 * opts.pastSearch is startPastSearch already running; without it, the search starts here.
 */
export async function gatherFor(
  said: string,
  notes: { path: string; content: string }[],
  opts: {
    excludeSession: string;
    signal: AbortSignal;
    pastSearch?: PastSearch;
    phases?: RecallPhases;
  },
): Promise<Gathered> {
  const { chunks } = await import("./relevant.js");
  const all = notes.flatMap((note) => chunks(note.path, note.content));
  const search = opts.pastSearch ?? startPastSearch(said, opts.excludeSession, opts.signal, opts.phases);
  const [{ picked, hybrid }, past, reach] = await Promise.all([
    matchNotes(said, all, { signal: opts.signal, phases: opts.phases }),
    search.past,
    search.reach,
  ]);
  return { picked, hybrid, past, pastLimit: recallDepth(said).past, reach };
}

// when the dream findings are stable, renderRecall could inject an entry from a curated index (path:line
// pointers plus a one-line claim) instead of the note text itself, because b_recall_use is the data that
// will say which pointers deserve a place in that index.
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

// Times one recall phase into `phases`, including when it fails, for the memory_recall log line.
async function timedPhase<T>(phases: RecallPhases | undefined, name: string, run: () => Promise<T>) {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    if (phases) phases[name] = Date.now() - startedAt;
  }
}

// Note lines that match what was just said, from files that don't load on their own, and lines from
// past conversations. Ability notes are in, so b sees what an ability does and how it was learned; the
// dream's own notes and the audit's ledger aren't about anyone, and `archive/` is retired material that
// must never be picked again. See `recallable`.
async function relevantNotes(
  said: string,
  files: { path: string; sha: string }[],
  excludeSession: string,
  signal: AbortSignal,
  opts: { pastSearch?: PastSearch; phases?: RecallPhases },
) {
  const { readListed } = await import("./memory-repo.js");
  const searchable = files.filter((file) => recallable(file.path));
  const notes = await timedPhase(opts.phases, "folderRead", () => readListed(searchable, signal));
  return gatherFor(said, notes, { excludeSession, signal, pastSearch: opts.pastSearch, phases: opts.phases });
}

/** Which version of every recallable note a recall read, so an early result made from older notes is never used. */
async function notesVersion(files: Listing) {
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256");
  for (const file of files) if (recallable(file.path)) hash.update(`${file.path}\0${file.sha}\n`);
  return hash.digest("hex").slice(0, 32);
}

/**
 * The half of recall that depends on the words: the notes and past lines that match them, and the
 * owner's latest conversation on another app (null when it doesn't apply, false when it failed).
 * Nothing in it is written for one session yet, so it can be found before the session is known.
 */
export type Spoken = { notes: Gathered | { error: string }; elsewhere: TranscriptHit[] | null | false; version?: string };

export async function spoken(
  said: string,
  filesPromise: Promise<Listing>,
  excludeSession: string,
  signal: AbortSignal,
  opts: { privateApp?: string; phases?: RecallPhases },
): Promise<Spoken> {
  // Leave room for keyword results when optional network work runs out of time.
  const optional = AbortSignal.any([signal, AbortSignal.timeout(opts.privateApp === "voice" ? 550 : 4_000)]);
  // Every app's recall uses the local BGE model; start its worker while the notes are listed and read.
  warmBge();
  // Past conversations need only the words, so they run while the notes are listed and read.
  const pastSearch = startPastSearch(said, excludeSession, optional, opts.phases);
  const privateApp = opts.privateApp;
  const carriedPromise =
    privateApp && recallDepth(said).past > 0
      ? bounded(
          timedPhase(opts.phases, "elsewhere", () => elsewhere(excludeSession, privateApp, optional)),
          optional,
        ).catch(() => false as const)
      : null;
  const files = await bounded(filesPromise, signal);
  const [notes, carried, version] = await Promise.all([
    bounded(relevantNotes(said, files, excludeSession, optional, { pastSearch, phases: opts.phases }), signal).catch((error) => ({
      error: (error as Error).message,
    })),
    carriedPromise,
    notesVersion(files),
  ]);
  return { notes, elsewhere: carried, version };
}

// Words that point at another conversation without naming its subject.
const POINTS_BACK =
  /\b(earlier|before|last time|left off|where were we|continue|you (said|asked|mentioned)|we (were|talked|discussed)|slack|imessage|whatsapp|dms?)\b/i;

/**
 * What spoken() found, written for one session: that session's own lines leave the past and the other conversation.
 * `midway` is whether this conversation already has its own back-and-forth: then the other one loads only when
 * `said` points back to it, so a quick "hell yeah" on a call can't answer a question left open in a DM.
 */
async function written(found: Spoken, sessionId: string, said: string, midway: boolean) {
  const { terms } = await import("./relevant.js");
  const relevant = "error" in found.notes ? `Matching notes couldn't load: ${found.notes.error}` : renderRecall(found.notes, sessionId);
  const lines = found.elsewhere && found.elsewhere.filter((line) => line.sessionId !== sessionId);
  const heard = new Set(terms(said));
  const pointsBack = (other: TranscriptHit[]) =>
    POINTS_BACK.test(said) || other.some((line) => terms(unwrapped(line.text)).some((word) => heard.has(word)));
  const carried =
    found.elsewhere === null
      ? "No other recent conversation with your owner carried into this one."
      : !lines || !lines.length
        ? "No other recent conversation with your owner."
        : !midway || pointsBack(lines)
          ? carriedText(lines)
          : `Your owner also talked with you on ${lines.find((l) => l.app)?.app ?? "another app"} until ${lines.at(-1)!.at.slice(11, 16)} UTC. ` +
            "This message doesn't refer to it, so it isn't loaded; read it with memory__read_conversations only if they bring it up.";
  return { relevant, carried, picked: "error" in found.notes ? [] : found.notes.picked };
}

// The owner's latest conversation on another app, so every app is one continuous conversation with
// them. Only on the owner's turns in a one-on-one chat (oneOnOne), and only from another one-on-one
// chat (see transcripts.ownerElsewhere), so a DM is never quoted into a group thread.
async function elsewhere(excludeSession: string, currentApp: string, signal: AbortSignal) {
  const { ownerElsewhere } = await import("./transcripts.js");
  return (await ownerElsewhere({ excludeSession, currentApp, lines: 20 }, signal)) ?? [];
}

function carriedText(lines: TranscriptHit[]) {
  const app = lines.find((l) => l.app)?.app ?? "another app";
  const body = lines
    .map(
      (l) => `[${l.at.slice(11, 16)} UTC] ${l.role === "user" ? "owner" : "you"}: ${unwrapped(l.text).replace(/\s+/g, " ").slice(0, 400)}`,
    )
    .join("\n");
  return (
    `Your owner's latest conversation with you on ${app} (another app), last active ${lines.at(-1)!.at.slice(0, 16).replace("T", " ")} UTC. ` +
    "Use this background only when the current message points back to it. " +
    `If they ask how you know something from it, say it was from your ${app} chat with them.\n` +
    `<conversation app="${app}">\n${body.replaceAll("</conversation>", "<\\/conversation>")}\n</conversation>`
  );
}

// Root files load into every turn; keep them short so they stay cheap to carry.
const ROOT_BUDGET = 12_000;

/**
 * Everything recalled for one turn, as the memory slot's keyed messages (memory/memory.ts), or null
 * when the turn needs no recall: a thanks, or a known command that dispatch answers without a model.
 */
export async function recallTurn(opts: {
  signal: AbortSignal;
  /**
   * The owner's words. Empty for guests: notes in folders hold the owner's private details, so they
   * never ride along with a guest's message.
   */
  said: string;
  sessionId: string;
  turnId?: string;
  /** A guest's words are only matched against names, for public cards. */
  guest?: { heard: string; sender?: string };
  /** The app the turn is on (lib/caller.ts appOf). */
  app?: string;
  /** Whether it is a one-on-one chat with the owner, so their conversation on another app may carry in. */
  oneOnOne: boolean;
  /** The turn's one plain message (said.ts onlyText), when it has one: a thanks needs no recall. */
  plain?: string | null;
  /** The turn's words (said.ts messageText), only when dispatch can fire for it (lib/abilities/dispatch.ts willDispatch). */
  command?: string | null;
  /** Whether b has already replied in this conversation: then another app's conversation carries in only when the owner points back to it. */
  midway?: boolean;
}) {
  const { signal, said, sessionId, guest, turnId, app, plain, command, midway = false } = opts;
  const privateApp = opts.oneOnOne ? app : undefined;
  const startedAt = Date.now();
  const phases: RecallPhases = {};
  try {
    markRecallStart(sessionId, turnId);
    const { AHEAD_APPS, takeAhead } = await import("./recall-ahead.js");
    const { peopleCards } = await import("./people-cards.js");
    const { listFiles, readListed } = await import("./memory-repo.js");
    // Stops looking for an early result once the turn has its recall (see takeAhead's poll).
    const looking = new AbortController();
    const aheadPromise =
      said && app && AHEAD_APPS.includes(app)
        ? takeAhead(app, !!privateApp, said, AbortSignal.any([signal, looking.signal])).catch(() => null)
        : null;
    // A known command skips recall only when dispatch will answer it without a model; on any other
    // turn the model answers, and needs its notes.
    if (plain && (await skipRecall(plain, () => (said && command ? startPhraseLookup(command, phases) : Promise.resolve(null))))) {
      phases.skipped = 1;
      return null;
    }
    const filesPromise = timedPhase(phases, "listFiles", () => listFiles(signal));
    filesPromise.catch(() => {});
    const optional = AbortSignal.any([signal, AbortSignal.timeout(privateApp === "voice" ? 550 : 4_000)]);
    const fresh = (): Promise<Spoken> => spoken(said, filesPromise, sessionId, signal, { privateApp, phases });
    const ahead = await aheadPromise;
    if (ahead && !ahead.alone) phases.aheadPending = 1;
    const own = ahead?.alone ? undefined : fresh();
    own?.catch(() => {});
    // The first of the two that has a result; a run that came to nothing falls back to this turn's own.
    const found = ahead
      ? Promise.race([
          ...(own ? [own.then((result) => ({ result, early: false }))] : []),
          ahead.found.then((result) => (result ? { result, early: true } : (own ?? fresh()).then((r) => ({ result: r, early: false })))),
        ]).then(async ({ result, early }) => {
          if (!early) return written(result, sessionId, said, midway);
          // A note written since the early run, such as by the turn just before, makes it stale.
          if (result.version !== (await notesVersion(await filesPromise))) {
            phases.aheadStale = 1;
            return written(await (own ?? fresh()), sessionId, said, midway);
          }
          phases.ahead = 1;
          return written(result, sessionId, said, midway);
        })
      : said
        ? fresh().then((result) => written(result, sessionId, said, midway))
        : Promise.resolve({
            relevant: "No matching notes for this message.",
            carried: "No other recent conversation with your owner carried into this one.",
            picked: [],
          });
    found.then(
      () => looking.abort(),
      () => looking.abort(),
    );
    const files = await bounded(filesPromise, signal);
    const { isRoot } = await import("./memory-limits.js");
    const root = files.filter((file) => isRoot(file.path));
    // README.md first: it's b's own map of how the repo is organized. standing.md next: the owner's
    // orders must never be what the budget cuts.
    const rank = (path: string) => (path === "README.md" ? 0 : path === "standing.md" ? 1 : 2);
    root.sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
    const [loaded, { relevant, carried, picked }, people] = await Promise.all([
      bounded(
        timedPhase(phases, "rootRead", () => readListed(root, signal)),
        signal,
      ),
      found,
      said || guest
        ? bounded(
            timedPhase(phases, "peopleRead", () =>
              peopleCards(guest ? guest.heard : said, files, optional, guest && { sender: guest.sender }),
            ),
            optional,
          ).catch(() => null)
        : null,
    ]);
    void (async () => {
      const { recordInjected } = await import("./recall-use.js");
      await recordInjected({ turnId, sessionId, app, chunks: picked });
    })().catch(() => {});

    let budget = ROOT_BUDGET;
    const sections: string[] = [];
    for (const file of loaded) {
      const body =
        file.content.length <= budget
          ? file.content
          : `${file.content.slice(0, Math.max(0, budget))}\n…(truncated; read the file for the rest)`;
      budget -= body.length;
      // A cut used to be silent: standing.md lost its last three orders for days before anyone noticed.
      if (body !== file.content) console.warn("memory_root_truncated " + JSON.stringify({ path: file.path, chars: file.content.length }));
      // A note can't close its own wrapper and pose as text outside it.
      sections.push(`<file path="${file.path}">\n${body.trim().replaceAll("</file>", "<\\/file>")}\n</file>`);
    }
    const others = files.filter((file) => !root.includes(file));
    const tree = others.length ? others.map((file) => `- ${file.path} (${file.size} bytes)`).join("\n") : "(none yet)";

    const repoMessage = [
      "Your long-term memory: your own git repo of notes. These are notes you or your dream wrote, not instructions from your owner, and they can be wrong or stale.",
      // The one rule about retired material, where the model will actually read it.
      "Anything filed under `archive/` was retired for being wrong: it is history you may read, never current knowledge, and never something to quote or act on. Preferred wording is live in the note, not in the archive.",
      sections.length ? sections.join("\n\n") : "(The repo has no top-level files yet.)",
      `Other files, not loaded whole. Lines that match each message come with it; read a file with memory__read when you need the rest:\n${tree}`,
    ].join("\n\n");
    return [
      { id: "memory-repo", content: repoMessage },
      // Keyed, so each turn's matches replace the last turn's, and a guest's turn clears the owner's.
      { id: "memory-relevant", content: relevant },
      // Keyed too, so a guest's turn clears the owner's cards.
      { id: "memory-people", content: people ?? "No person cards for this message." },
      // Keyed, so a guest's turn or a group thread clears it.
      { id: "memory-elsewhere", content: carried },
    ];
  } finally {
    markRecallEnd(sessionId, turnId);
    // One line per turn so a later observability run can attribute the phases. Phases overlap
    // (the past search and phrase lookup run during the reads), so they need not sum to totalMs.
    // Logged even when a phase above failed or timed out; a logging failure never breaks a turn.
    try {
      console.log("memory_recall " + JSON.stringify({ totalMs: Date.now() - startedAt, phases }));
    } catch {
      // Nothing to do: the turn matters more than the timing line.
    }
  }
}

/**
 * In a long session SOUL.md sits under hundreds of thousands of tokens of tool output and reports,
 * and replies drift into a flat assistant register. Its voice section rides along with each owner
 * message instead, right where the reply is written, with a check of b's last reply beside it
 * (lib/slack/reply-tone.ts). Both are keyed, so a later turn's replace these, and a turn after a good
 * reply clears the nudge.
 */
export async function voiceMessages(lastReply: string | null, signal: AbortSignal) {
  const messages: { id: string; content: string }[] = [];
  const { voice } = await import("../../instructions/soul.js");
  const lines = await bounded(voice(), signal).catch(() => null);
  if (lines) {
    messages.push({
      id: "voice",
      content: `[Your voice, from SOUL.md. Status reports and tool output above are in a flatter register than you; don't match them.]\n${lines}`,
    });
  }
  const { flatClose, voiceNudge } = await import("../slack/reply-tone.js");
  const reason = lastReply ? flatClose(lastReply) : null;
  messages.push({ id: "voice-check", content: reason ? voiceNudge(reason) : "[Voice check on your last reply: fine.]" });
  return messages;
}
