// Hard size caps on b's notes, checked where b writes them (memory__write and memory__edit).
//
// For weeks the prompts said "keep notes short" and the notes still grew as changelogs: two notes about
// b herself reached 60K and 41K, and the top-level files overran the loader's budget, which then cut the
// end of standing.md off every turn without a word. A cap in a prompt is a wish. So a write that would
// grow a note past its cap is refused, and the only way to add to a full note is to consolidate it
// first: rewrite it as what is true now. Shrinking is always allowed, so a consolidation or a
// retirement never gets stuck behind the cap.
//
// Sizes are UTF-8 bytes, the unit the repo listing reports, which is never less than the characters
// the loader counts.

/** Any one note. */
export const NOTE_CAP = 8_000;
/** README, lessons and standing together. The loader's hard budget is 12,000; the gap is headroom. */
export const ROOT_CAP = 10_000;

/** Ledgers, cursors and retired material: bookkeeping that recall never picks from. */
const UNCAPPED = ["archive/", "audit/", "dream/", "optimizer/", "journal/"];

/** Top-level notes that load whole into every turn. SOUL.md loads separately, as identity. */
export function isRoot(path: string) {
  return !path.includes("/") && /\.md$/i.test(path) && path !== "SOUL.md";
}

/** Why this write must be refused, or null when it may go ahead. */
export function sizeLimitError(path: string, content: string, listing: readonly { path: string; size: number }[]) {
  if (!/\.md$/i.test(path) || UNCAPPED.some((dir) => path.startsWith(dir))) return null;
  const before = listing.find((file) => file.path === path)?.size ?? 0;
  const after = Buffer.byteLength(content, "utf8");
  if (after <= before) return null;
  if (isRoot(path)) {
    const total = listing.filter((file) => isRoot(file.path) && file.path !== path).reduce((sum, file) => sum + file.size, after);
    if (total <= ROOT_CAP) return null;
    return (
      `The top-level notes would total ${total} bytes, over their ${ROOT_CAP} cap. They load into every conversation and the loader ` +
      "silently cuts whatever runs past its budget. Make room first: move detail into a folder note, merge overlapping lines, or retire a stale one."
    );
  }
  if (after <= NOTE_CAP) return null;
  return (
    `${path} would be ${after} bytes, over the ${NOTE_CAP} cap for a note. Consolidate it first: rewrite the whole file as what is true now, ` +
    "by topic in present tense, drop history git already keeps, and retire lines that were wrong. Then add this."
  );
}
