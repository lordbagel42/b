// A message's words are known well before eve starts its turn: the channel still has to deliver it,
// and eve its own setup. So the channels start the words-dependent half of recall the moment a
// message from the owner arrives (recallAhead), and the turn's recall takes the result (takeAhead)
// instead of starting over. It's keyed by app, privacy and words, never by session: the result is
// written for the session only when the turn takes it. A turn on this instance joins the run in
// flight. One on another instance reads Vercel's regional runtime cache, where a marker says a run
// is coming and the result lives for 30 s because it holds note lines; while the run is still
// going, the turn recalls too and keeps whichever finishes first. Changed words recall as before.

import { mayDispatch } from "../abilities/dispatch.js";
import type { Spoken } from "./recall.js";
import { commandText } from "../said.js";

// The runs in flight on this instance live on globalThis, NOT in a module-level Map: the eve bundler
// emits separate tree-shaken copies of a module per chunk (see lib/models/turn-clock.ts and the listing
// prefetch in lib/memory/memory-repo.ts). A channel's copy fills this (recallAhead) and the memory
// provider's copy reads it (takeAhead), so a module-level Map would be two Maps and no turn would
// ever join a run. Both copies resolve the same key when they load. Do not "simplify" it.
type AheadRuns = Map<string, Promise<Spoken | null>>;
const aheadRuns: AheadRuns = ((globalThis as { __b_recall_ahead__?: AheadRuns }).__b_recall_ahead__ ??= new Map());
/** The apps whose channels recall ahead; only their turns look for a result. */
export const AHEAD_APPS = ["slack", "whatsapp", "imessage", "voice", "events"];

async function aheadKey(app: string, privately: boolean, said: string) {
  const { createHash } = await import("node:crypto");
  // Channels see the words a little differently formatted than the turn does: case, punctuation, and
  // Slack's mrkdwn, which eve turns into Markdown (entities decoded, `<url|label>` becoming
  // `[label](url)`). So the key is the set of words, which the matching mostly works from anyway.
  const words = said
    .slice(-2_000)
    .replace(/&(amp|lt|gt);/g, " ")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const key = [...new Set(words)].sort().join(" ");
  return createHash("sha256")
    .update(`${app}\0${privately ? 1 : 0}\0${key}`)
    .digest("hex")
    .slice(0, 32);
}

const aheadCache = async () => (await import("@vercel/functions")).getCache({ namespace: "recall-ahead" });
const isSpoken = (hit: unknown): hit is Spoken => typeof (hit as Spoken | null)?.notes === "object";

/**
 * Starts recall for a message from the owner before eve delivers it. `privately` is whether it's a
 * one-on-one chat (memory.ts oneOnOne), and `app` is the turn's app (lib/caller.ts appOf). Never throws.
 */
export async function recallAhead(app: string, said: string, privately: boolean) {
  try {
    if (!said.trim()) return;
    const key = await aheadKey(app, privately, said);
    if (aheadRuns.has(key)) return;
    if (aheadRuns.size > 50) aheadRuns.clear();
    const startedAt = Date.now();
    const run = (async () => {
      const { recallBudget, skipRecall, spoken, startPhraseLookup } = await import("./recall.js");
      // A known phrase skips recall only where the turn can dispatch it (lib/abilities/dispatch.ts): on every
      // other app the model answers the command, and needs its notes.
      const command = commandText(said);
      const known = () => (command && mayDispatch(app, privately, command) ? startPhraseLookup(command) : Promise.resolve(null));
      if (await skipRecall(said, known)) return null;
      const signal = AbortSignal.timeout(recallBudget(app));
      const { listFiles } = await import("./memory-repo.js");
      return spoken(said, listFiles(signal), "", signal, { privateApp: privately ? app : undefined });
    })().catch(() => null);
    aheadRuns.set(key, run);
    const cache = await aheadCache();
    await cache.set(key, { pending: startedAt }, { ttl: 30, name: "" }).catch(() => {});
    const result = await run;
    // Unless a turn on this instance already took it, it moves to the cache, which any turn takes
    // from once, and is gone after 30 s: the next message may change the notes it matched.
    if (aheadRuns.get(key) === run) {
      await (result ? cache.set(key, result, { ttl: 30, name: "" }) : cache.delete(key));
      aheadRuns.delete(key);
      // Taken here, perhaps before the marker landed: don't leave it for a turn elsewhere to wait on.
    } else await cache.delete(key);
    console.log("memory_ahead " + JSON.stringify({ app, ms: Date.now() - startedAt, skipped: !result }));
  } catch (error) {
    console.warn("recall ahead failed", error);
  }
}

/** A recall started ahead for these words: `alone` when it's certain to arrive, so the turn needn't recall too. */
export async function takeAhead(app: string, privately: boolean, said: string, signal: AbortSignal) {
  const { bounded } = await import("./recall.js");
  const key = await aheadKey(app, privately, said);
  const cache = await aheadCache();
  // Taken once: the note lines shouldn't sit in the cache after the turn has them.
  const forget = () => void cache.delete(key).catch(() => {});
  const local = aheadRuns.get(key);
  if (local) {
    aheadRuns.delete(key);
    forget();
    // It started earlier with the same budgets, so it finishes no later than starting over would.
    return { alone: true, found: bounded(local, signal).catch(() => null) };
  }
  const hit = await bounded(cache.get(key), AbortSignal.timeout(25)).catch(() => null);
  if (isSpoken(hit)) {
    forget();
    return { alone: true, found: Promise.resolve(hit) };
  }
  if (!hit) return null;
  // Still running on another instance: look again until it lands or the turn's own recall wins.
  const poll = async (): Promise<Spoken | null> => {
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const next = await cache.get(key);
      if (isSpoken(next)) {
        forget();
        return next;
      }
      if (!next) return null;
    }
    return null;
  };
  return { alone: false, found: bounded(poll(), signal).catch(() => null) };
}
