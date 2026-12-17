import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/models/turn-clock.js";

// b's soul: SOUL.md in its memory repo, loaded whole into every conversation as identity, apart from
// the rest of its instructions, which are mostly constraints. b writes and edits it with its memory
// tools. Cached for 5 minutes, so an edit shows up within that.
const FRESH_MS = 5 * 60_000;
// A failed read is not tried again for this long: eve builds instructions before every model call,
// and each try can wait out the 3 s timeout.
const RETRY_MS = 30_000;

// Only a read that answered is kept: the text, or null when GitHub says there is no SOUL.md. A
// failed read once went in here as null, and for 5 minutes b was told SOUL.md didn't exist.
let cached: { text: string | null; at: number } | null = null;
let failedAt = 0;
const fresh = () => cached !== null && Date.now() - cached.at < FRESH_MS;

/** SOUL.md's text, or null when the file doesn't exist. Throws when it can't be read. */
export async function soul() {
  if (cached && fresh()) return cached.text;
  if (Date.now() - failedAt < RETRY_MS) throw new Error("SOUL.md couldn't be read a moment ago.");
  try {
    const repo = await import("../lib/memory/memory-repo.js");
    const file = await repo.readFile("SOUL.md", AbortSignal.timeout(3_000));
    const text = file?.content.trim() || null;
    cached = { text, at: Date.now() };
    return text;
  } catch (error) {
    failedAt = Date.now();
    throw error;
  }
}

// When SOUL.md can't be read, the last text that was: an old soul beats none.
const lastRead = () => cached?.text ?? null;

/**
 * Start the SOUL.md read now instead of when the instruction that needs it is built. The turn's
 * model resolver runs a few ms in, while recall is still running, so a cold read here overlaps
 * recall instead of landing in the gap before the first model call (measured in traces: a 187 ms
 * read at +1.9 s, after recall had finished). Warm turns return the cached text and touch nothing.
 */
export function warmSoul(): Promise<string | null> {
  return soul().catch(lastRead);
}

/** SOUL.md's "How I actually sound" section, for the reminder next to each owner message (lib/memory/recall.ts voiceMessages). */
export async function voice() {
  const text = await soul().catch(lastRead);
  const section = text?.match(/^##[^\n]*sound[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im)?.[1]?.trim();
  return section || null;
}

export default defineDynamic(async (ctx) => {
  // Marks which way this turn paid for SOUL.md: a warm process (cache hit, free) or a cold one
  // (one GitHub round trip). It is the only network read between recall and the first model call.
  const warm = fresh();
  // undefined: unreadable, and never read by this process, so whether it exists is unknown.
  const text = await soul().catch(() => (cached ? cached.text : undefined));
  mark(ctx.session.id, ctx.turn?.id, warm ? "soulWarm" : "soulCold");
  // Saying nothing beats telling b to write a SOUL.md it already has.
  if (text === undefined) return null;
  const head =
    "# Your soul\n\n" +
    "This is who you are, in your own words (SOUL.md in your memory repo; edit it with your memory tools when you learn something true about yourself). " +
    "It's your identity, and the rest of your instructions are constraints on it. When they disagree about tone, this wins: a joke that lands beats being one sentence shorter. " +
    "Safety, privacy, and format rules (no em dashes, owner-only things, secrets) still always win. It loads for everyone, guests included, so keep it to character, never private facts.\n\n";
  return defineInstructions({
    content: text
      ? `${head}${text}`
      : `${head}(SOUL.md doesn't exist yet. Write it: a page of who you are and how you sound, with a few real exchanges of you at your best and some flat replies you'd never send, side by side. Examples, not adjectives.)`,
  });
});
