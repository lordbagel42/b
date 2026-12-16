// Picks the parts of b's notes that matter for what was just said, so they reach the model with
// the message instead of waiting for b to think of searching. OpenClaw and Hermes both recall this
// way; without it, a note b wrote ("strip light means light.h612d") sat in a file b never opened
// and every call started from scratch.
//
// This file is the keyword half: BM25 over note chunks. lib/memory/recall.ts adds BGE embeddings and past
// conversations. A chunk is one line of a note (b writes notes as bullets) carrying its file and
// nearest heading, so a snippet makes sense on its own; a very long line splits at sentences.

export type Chunk = { path: string; heading: string; text: string; line: number };

const STOP = new Set(
  "a about an and any are as at be but by can do does for from get got had has have he her his how i i'm if in is it it's its just know let like me my no not of on or our she so some tell that the their them then there they this to too um uh up us was we what when where which who why will with would you your yeah okay ok please hey b can you could".split(
    " ",
  ),
);

/** The meaningful words of a text, lowercase, without filler. */
export function words(text: string) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? [])
    .map((word) => word.replace(/[._-]+$/, ""))
    .filter((word) => word.length > 1 && !STOP.has(word));
}

// Words with a crude plural/verb ending strip, so "lights" finds "light" and "turned" finds "turn".
export function terms(text: string) {
  return words(text).map((word) => (word.length > 4 ? word.replace(/(ing|ed|es|s)$/, "") : word));
}

const LONG = 500;
const PIECE = 400;

// A long line becomes pieces of whole sentences, each under PIECE characters where it can be.
// the line number rides along so every piece of one long line points at the same real file line.
function pieces(line: string, lineNumber: number): { text: string; line: number }[] {
  if (line.length <= LONG) return [{ text: line, line: lineNumber }];
  // Split after sentence punctuation followed by a space, so ".200" and "1.2" stay whole.
  const sentences = line.split(/(?<=[.;!?])\s+/);
  const out: string[] = [];
  let current = "";
  for (const sentence of sentences.map((s) => s.trim()).filter(Boolean)) {
    if (current && current.length + sentence.length + 1 > PIECE) {
      out.push(current);
      current = "";
    }
    current = current ? `${current} ${sentence}` : sentence;
  }
  if (current) out.push(current);
  return out.map((text) => ({ text, line: lineNumber }));
}

export function chunks(path: string, content: string): Chunk[] {
  const out: Chunk[] = [];
  let heading = "";
  for (const [index, raw] of content.split("\n").entries()) {
    const line = raw.trim();
    if (!line || line === "---") continue;
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      heading = h[1]!.trim();
      continue;
    }
    for (const piece of pieces(line, index + 1)) out.push({ path, heading, text: piece.text, line: piece.line });
  }
  return out;
}

/** BM25 score of each chunk for `query`, in the chunks' order; 0 where nothing matches. */
export function bm25(query: string, all: Chunk[]) {
  const want = [...new Set(terms(query))];
  if (!want.length || !all.length) return all.map(() => 0);
  // The heading stays out: every bullet under "Shipped (all merged)" would match "merged". Embeddings
  // still see it (lib/memory/recall.ts), so a line keeps its context.
  const docs = all.map((chunk) => terms(chunk.text));
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const df = new Map(want.map((term) => [term, docs.filter((doc) => doc.includes(term)).length]));
  const k1 = 1.2;
  const b = 0.75;
  return docs.map((doc) => {
    let score = 0;
    for (const term of want) {
      const tf = doc.filter((word) => word === term).length;
      if (!tf) continue;
      const n = df.get(term)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avg));
    }
    return score;
  });
}

// A section's bullets are near-duplicates to a query; more than two crowd out every other note.
const PER_SECTION = 2;
const PER_FILE = 3;

/** The best-scoring chunks, best first, up to `limit` and `budget` characters and two per section, three per file. */
export function pick(all: Chunk[], scores: number[], opts: { limit: number; budget: number; min: number }) {
  const picked: Chunk[] = [];
  const perSection = new Map<string, number>();
  const perFile = new Map<string, number>();
  let used = 0;
  const order = scores.map((score, i) => ({ score, i })).filter((s) => s.score > opts.min).sort((x, y) => y.score - x.score);
  for (const { i } of order) {
    if (picked.length >= opts.limit) break;
    const chunk = all[i]!;
    const section = `${chunk.path}\0${chunk.heading}`;
    if (used + chunk.text.length > opts.budget || (perSection.get(section) ?? 0) >= PER_SECTION || (perFile.get(chunk.path) ?? 0) >= PER_FILE) continue;
    perSection.set(section, (perSection.get(section) ?? 0) + 1);
    perFile.set(chunk.path, (perFile.get(chunk.path) ?? 0) + 1);
    picked.push(chunk);
    used += chunk.text.length;
  }
  return picked;
}
