import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/turn-clock.js";

// b's soul: SOUL.md in its memory repo, loaded whole into every conversation as identity, apart from
// the rest of its instructions, which are mostly constraints. b writes and edits it with its memory
// tools. Cached for 5 minutes, so an edit shows up within that.
let cached: { text: string | null; at: number } | null = null;

export async function soul() {
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.text;
  const repo = await import("../lib/memory-repo.js");
  const file = (await repo.readFile("SOUL.md", AbortSignal.timeout(3_000)).catch(() => null)) ?? null;
  const text = file?.content.trim() || null;
  cached = { text, at: Date.now() };
  return text;
}

/**
 * Start the SOUL.md read now instead of when the instruction that needs it is built. The turn's
 * model resolver runs a few ms in, while recall is still running, so a cold read here overlaps
 * recall instead of landing in the gap before the first model call (measured in traces: a 187 ms
 * read at +1.9 s, after recall had finished). Warm turns return the cached text and touch nothing.
 */
export function warmSoul(): Promise<string | null> {
  if (cached && Date.now() - cached.at < 5 * 60_000) return Promise.resolve(cached.text);
  return soul().catch(() => cached?.text ?? null);
}

/** SOUL.md's "How I actually sound" section, for the reminder next to each owner message (memory.ts). */
export async function voice() {
  const text = await soul().catch(() => cached?.text ?? null);
  const section = text?.match(/^##[^\n]*sound[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im)?.[1]?.trim();
  return section || null;
}

export default defineDynamic(async (ctx) => {
  // Marks which way this turn paid for SOUL.md: a warm process (cache hit, free) or a cold one
  // (one GitHub round trip). It is the only network read between recall and the first model call.
  const warm = cached !== null && Date.now() - cached.at < 5 * 60_000;
  const text = await soul().catch(() => cached?.text ?? null);
  try {
    const turn = (ctx as { turn?: { id?: string } }).turn?.id;
    mark((ctx as { session?: { id?: string } }).session?.id, turn, warm ? "soulWarm" : "soulCold");
  } catch {
    // The timing mark is never worth breaking an instruction.
  }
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
