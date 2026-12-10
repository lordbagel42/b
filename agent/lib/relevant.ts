// Picks the parts of b's notes that matter for what was just said, so they reach the model with
// the message instead of waiting for b to think of searching. OpenClaw and Hermes both recall this
// way; without it, a note b wrote ("strip light means light.h612d") sat in a file b never opened
// and every call started from scratch.
//
// Plain BM25 over note chunks: a chunk is one line (a bullet or a paragraph line, as b writes
// notes), carrying its file and nearest heading so a snippet makes sense on its own.

export type Chunk = { path: string; heading: string; text: string };

const STOP = new Set(
  "a an and are as at be but by can do does for from had has have he her his how i i'm if in is it it's its just like me my no not of on or our she so that the their them then there they this to too um uh up us was we what when where which who why will with would you your yeah okay ok please hey b can you could".split(
    " ",
  ),
);

// Lowercase words with a crude plural/verb ending strip, so "lights" finds "light" and "turned" finds "turn".
export function terms(text: string) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? [])
    .map((word) => word.replace(/[._-]+$/, ""))
    .filter((word) => word.length > 1 && !STOP.has(word))
    .map((word) => (word.length > 4 ? word.replace(/(ing|ed|es|s)$/, "") : word));
}

export function chunks(path: string, content: string): Chunk[] {
  const out: Chunk[] = [];
  let heading = "";
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line === "---") continue;
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      heading = h[1]!.trim();
      continue;
    }
    out.push({ path, heading, text: line });
  }
  return out;
}

/** The `limit` chunks that best match `query`, best first, within `budget` characters. */
export function rank(query: string, all: Chunk[], opts: { limit: number; budget: number }) {
  const want = [...new Set(terms(query))];
  if (!want.length || !all.length) return [];
  const docs = all.map((chunk) => terms(`${chunk.heading} ${chunk.text}`));
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const df = new Map(want.map((term) => [term, docs.filter((doc) => doc.includes(term)).length]));
  const k1 = 1.2;
  const b = 0.75;
  const scored = docs.map((doc, i) => {
    let score = 0;
    for (const term of want) {
      const tf = doc.filter((word) => word === term).length;
      if (!tf) continue;
      const n = df.get(term)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avg));
    }
    return { chunk: all[i]!, score };
  });
  const picked: Chunk[] = [];
  let used = 0;
  for (const { chunk, score } of scored.filter((s) => s.score > 0).sort((x, y) => y.score - x.score)) {
    if (picked.length >= opts.limit) break;
    if (used + chunk.text.length > opts.budget) continue;
    picked.push(chunk);
    used += chunk.text.length;
  }
  return picked;
}
