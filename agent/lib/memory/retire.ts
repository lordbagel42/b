// Retiring a note: the one way a claim leaves b's live memory.
//
// A stale line lies to b in a way a wrong tool result never does. A tool failure is an event b sees
// happen; a wrong note arrives as something b already knows, in b's own voice, in the same block as
// every true line, so it never gets checked. Two real deaths came from that in one day: a note said
// Vercel Connect grants don't persist across deploys (they do), and a note said b's iMessage channel
// was "iMessage/RCS via Photon" (Photon has no RCS channel, ever). Both were repeated to the owner as
// fact. Appending the correction beside the stale line does not fix it: recall picks lines by meaning,
// so the old claim keeps getting picked next to the new one, and the model has no reason to trust the
// lower one.
//
// So a retired claim is MOVED, not annotated. It leaves the file the model reads and lands in
// `archive/<same path>`, dated, with why it died and what replaced it. Recall never picks from
// `archive/` (lib/memory/recall.ts `recallable`), so the stale twin cannot sit next to the correction; the
// old wording survives for history and `memory__search_notes`, and `archive/` still shows up in the
// repo tree b is shown, so b can see that something was retired and go read it deliberately.
//
// This module is pure string work: no network, no database, so it can be tested offline and used from
// anywhere. memory.ts (the tool) owns the reads and commits.

/** Everything under here is history. Never a candidate for recall, never loaded. */
export const ARCHIVE_DIR = "archive/";

export const ARCHIVE_HEADER = [
  "# Retired notes",
  "",
  "Claims that left b's live memory because they were wrong, stale, or contradicted by the real system.",
  "Nothing in this folder is current. It is kept so a correction can be checked, not so a claim can be quoted.",
  "A line gets here through `memory__retire`, which names why it died and what replaced it.",
  "",
].join("\n");

/** Where a file's retired lines go: `lessons.md` -> `archive/lessons.md`, `people/x.md` -> `archive/people/x.md`. */
export function archivePathFor(path: string) {
  return `${ARCHIVE_DIR}${path}`;
}

/** True for archive material and for the folder itself. */
export function isArchived(path: string) {
  return path === ARCHIVE_DIR.slice(0, -1) || path.startsWith(ARCHIVE_DIR);
}

/** Report only references present on the line, never infer a source from a nearby commit. */
export function citations(text: string) {
  return [...text.matchAll(/\b(said|corrected)\s+(\d{4}-\d{2}-\d{2})[^\n]*?\bsession\s+([\w:.-]+)/gi)].map(([, kind, date, sessionId]) => ({
    kind,
    date,
    sessionId,
  }));
}

export type RetireInput = {
  /** The file the claim currently lives in, such as "lessons.md" or "people/U08R4KDL6UF.md". */
  path: string;
  /** That file's whole content. */
  content: string;
  /** The archive file's content, or null when it doesn't exist yet. */
  archive: string | null;
  /** A distinctive fragment of the one line being retired. */
  claim: string;
  /** Why it is dead: what it said, and what is actually true. */
  why: string;
  /** What b now holds instead, so the correction is named even when it lives in another file. */
  replacedBy: string;
  /** When correcting in place, swap the live line in the same write that removes it. */
  replacementLine?: string;
  /** ISO timestamp, so the archive is dated the same everywhere. */
  at: string;
};

export type RetirePlan = {
  /** The live file without the retired line. */
  content: string;
  /** The archive file with the new entry at the top. */
  archive: string;
  /** The exact line that was retired, trimmed. */
  removed: string;
  /** Its 1-based line number before removal, for the archive entry. */
  line: number;
};

const HOUR = (at: string) => at.slice(0, 16).replace("T", " ") + " UTC";

/**
 * Plans a retirement: removes the one line containing `claim` from the live file and prepends a dated
 * entry to the archive. Throws rather than guessing, because a wrong retirement deletes a fact.
 */
export function planRetire(input: RetireInput): RetirePlan {
  const path = input.path.trim();
  const claim = input.claim.trim();
  if (!path || isArchived(path)) throw new Error("Retire a live note, not an archive entry.");
  if (claim.length < 6) throw new Error("Give a distinctive fragment of the line to retire, at least 6 characters.");
  if (!input.why.trim()) throw new Error("Say why the claim is dead: that is the whole record a later run gets.");
  if (!input.replacedBy.trim()) throw new Error("Say what replaces it (or that nothing does), so no correction is silently dropped.");

  const lines = input.content.split("\n");
  const hits = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.trim().includes(claim));
  if (!hits.length) throw new Error(`No line in ${path} contains ${JSON.stringify(claim)}; read the file again.`);
  if (hits.length > 1) {
    throw new Error(
      `${hits.length} lines in ${path} contain ${JSON.stringify(claim)} (lines ${hits.map((h) => h.i + 1).join(", ")}); ` +
        "give more of the line so exactly one matches.",
    );
  }
  const hit = hits[0]!;
  const removed = hit.line.trim();
  if (/^#{1,6}\s/.test(removed)) throw new Error(`${path}:${hit.i + 1} is a heading; retire the claim under it, not the heading.`);

  // Drop the line, and the blank line after it when that would leave a double gap (bullets sit in
  // blocks; a removed middle bullet should not leave a hole).
  const kept = lines.slice();
  if (input.replacementLine !== undefined) {
    const line = input.replacementLine.trim();
    if (!line || /[\r\n]/.test(line) || line.startsWith("#")) throw new Error("Give one replacement fact, not a section.");
    kept[hit.i] = line;
  } else {
    kept.splice(hit.i, 1);
    if (kept[hit.i] === "" && kept[hit.i - 1] === "") kept.splice(hit.i, 1);
  }

  const entry = [
    `## ${HOUR(input.at)} · retired from ${path}:${hit.i + 1}`,
    "",
    `- claim: ${removed.replace(/^[-*]\s*/, "")}`,
    `- wrong because: ${input.why.trim()}`,
    `- replaced by: ${input.replacedBy.trim()}`,
    "",
  ].join("\n");

  return {
    content: kept.join("\n"),
    archive: insertEntry(input.archive, entry),
    removed,
    line: hit.i + 1,
  };
}

/** Newest first, right under the header (or a bare one when the file is new or hand-made). */
function insertEntry(archive: string | null, entry: string) {
  if (!archive?.trim()) return `${ARCHIVE_HEADER}\n${entry}`;
  const header = archive.startsWith("# Retired notes") ? archive : `${ARCHIVE_HEADER}\n${archive}`;
  const rest = header.slice("# Retired notes".length).replace(/^\s*\n/, "");
  return `# Retired notes\n\n${entry}\n${rest}`;
}
