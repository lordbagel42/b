// Runs relevantFor's embedding fallback offline: no network, database, or GitHub. The
// query embedding and phrase lookup are stubbed promises (as startQueryEmbedding /
// startPhraseLookup thread them in from turn start), and the said text is a single
// meaningful word, so transcripts.related returns [] before touching the database.
// Both paths below must produce byte-identical keyword-only content: the sequential
// version picked the same chunk by keyword when embeddings failed or were skipped.
//
// The cache-fill tests additionally stub the `ai` embedMany and the `./db.js` pool
// (module hooks, as in journal.test.ts): the fake pool records every insert per slice
// and answers the similarity query from what has actually been inserted.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

type StubConfig = {
  // Every requested chunk id is already in memory_chunk, with this embedding.
  haveAll?: boolean;
  embedding?: number[];
  // 1-based embedMany call that throws, to fail a later slice.
  failOnEmbedCall?: number;
  onEmbedCall?: (call: number) => void;
};

type StubState = {
  cfg: StubConfig;
  embedCalls: string[][];
  inserts: string[][];
  cache: Map<string, number[]>;
};

const state: StubState = { cfg: {}, embedCalls: [], inserts: [], cache: new Map() };
(globalThis as any).__recallStub = state;

function resetStub(cfg: StubConfig = {}) {
  state.cfg = cfg;
  state.embedCalls.length = 0;
  state.inserts.length = 0;
  state.cache.clear();
}

const aiStubSource = `
export async function embedMany(opts) {
  const s = globalThis.__recallStub;
  s.embedCalls.push([...opts.values]);
  if (opts.abortSignal?.aborted) throw opts.abortSignal.reason ?? new Error("aborted");
  if (s.cfg.failOnEmbedCall === s.embedCalls.length) throw new Error("chunk slice unavailable");
  s.cfg.onEmbedCall?.(s.embedCalls.length);
  const embedding = s.cfg.embedding ?? [1, 0];
  return { embeddings: opts.values.map(() => [...embedding]) };
}
`;

const dbStubSource = `
function parseVector(text) {
  try { return JSON.parse(text); } catch { return [1, 0]; }
}
function cosine(a, b) {
  const dot = a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
  const norm = (v) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  const denom = norm(a) * norm(b);
  return denom ? dot / denom : 0;
}
export async function db() {
  const s = globalThis.__recallStub;
  return {
    async query(sql, params = []) {
      if (sql.includes("insert into memory_chunk")) {
        const ids = params[0];
        const vectors = params[1];
        s.inserts.push([...ids]);
        ids.forEach((id, i) => s.cache.set(id, parseVector(vectors[i])));
        return { rows: [] };
      }
      if (sql.includes("embedding <=>")) {
        const queryVector = parseVector(params[0]);
        const ids = params[1];
        return { rows: ids.filter((id) => s.cache.has(id)).map((id) => ({ id, sim: cosine(queryVector, s.cache.get(id)) })) };
      }
      if (sql.includes("select id from memory_chunk")) {
        const ids = params[0];
        if (s.cfg.haveAll) {
          const vector = s.cfg.embedding ?? [1, 0];
          ids.forEach((id) => { if (!s.cache.has(id)) s.cache.set(id, [...vector]); });
          return { rows: ids.map((id) => ({ id })) };
        }
        return { rows: ids.filter((id) => s.cache.has(id)).map((id) => ({ id })) };
      }
      return { rows: [] };
    },
  };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "ai") return { url: "recall-test:ai", shortCircuit: true };
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "recall-test:db", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "recall-test:ai") return { format: "module", source: aiStubSource, shortCircuit: true };
    if (url === "recall-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { matchNotes, relevantFor } = await import("../agent/lib/recall.ts");

const notes = [
  {
    path: "notes/lights.md",
    content: "# Lights\n- The lanterns glow on the porch every evening.\n- Coats are stored in the hallway closet.",
  },
];

const expected =
  "Notes from your memory that match this message, picked by keyword, so check they fit. " +
  "They're already here: use them directly instead of searching your notes for the same thing.\n" +
  "- notes/lights.md › Lights: - The lanterns glow on the porch every evening.";

// A rejected embedding the way the real helper hands it over: a settle handler is
// already attached, so an unawaited rejection is handled, but awaiting it still throws.
function rejectedEmbedding() {
  const embedding = Promise.reject(new Error("embedding unavailable"));
  embedding.catch(() => {});
  return embedding;
}

async function captureErrors<T>(run: () => Promise<T>) {
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let result: T;
  try {
    result = await run();
  } finally {
    console.error = originalError;
  }
  return { result, errors };
}

const noteChunk = (i: number) => ({ path: `notes/note-${i}.md`, heading: "Lanterns", text: `lanterns note ${i}` });
const asEmbedText = (chunk: { path: string; heading: string; text: string }) =>
  `${chunk.path}${chunk.heading ? ` › ${chunk.heading}` : ""}: ${chunk.text}`;

test("a failed pre-started embedding falls back to keyword-only recall", async () => {
  const phases: Record<string, number> = {};
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let result: string;
  try {
    result = await relevantFor("lanterns", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      queryEmbedding: rejectedEmbedding(),
      phraseLookup: Promise.resolve(null),
      phases,
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(result, expected);
  assert.match(String(errors[0]?.[0]), /note embeddings failed/);
  assert.equal(typeof phases.vector, "number");
  assert.equal(typeof phases.past, "number");
});

test("a known phrase skips vectors and past conversations, with identical content", async () => {
  const phases: Record<string, number> = {};
  const result = await relevantFor("lanterns", notes, {
    sessionId: "test-session",
    signal: new AbortController().signal,
    // Never awaited on this path; the stub's attached handler keeps it from surfacing.
    queryEmbedding: rejectedEmbedding(),
    phraseLookup: Promise.resolve({ phrase: "lanterns", slug: "lights", args: {}, reply: "" }),
    phases,
  });
  assert.equal(result, expected);
  assert.equal("vector" in phases, false);
  assert.equal("past" in phases, false);
});

test("more missing chunks than one slice are inserted slice by slice and the turn stays hybrid", async () => {
  resetStub();
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() =>
    matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases,
    }),
  );
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  assert.ok(result.picked.length > 0);
  // 32 values a slice: two embed calls, each inserted before the next starts.
  assert.deepEqual(state.embedCalls.map((values) => values.length), [32, 8]);
  assert.deepEqual(state.inserts.map((ids) => ids.length), [32, 8]);
  assert.equal(new Set(state.inserts.flat()).size, 40);
  assert.deepEqual(Object.keys(phases).sort(), ["db", "vector"]);
});

test("a failed slice leaves earlier slices inserted, logs fill progress, and the turn stays hybrid over the cached chunks", async () => {
  resetStub({ failOnEmbedCall: 2 });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors } = await captureErrors(() =>
    matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases: {},
    }),
  );
  // Not keyword-only and not a throw: the query vector was already in hand, so the
  // turn still recalls from the first slice, which is already in the cache. The
  // chunks from the failed slice are uncached and score 0, so none are picked.
  assert.equal(result.hybrid, true);
  assert.ok(result.picked.length > 0);
  assert.ok(result.picked.every((chunk) => all.slice(0, 32).includes(chunk)));
  assert.equal(errors.length, 1);
  assert.equal(state.embedCalls.length, 2);
  assert.deepEqual(state.inserts.map((ids) => ids.length), [32]);
  const chars = all.slice(0, 32).reduce((sum, chunk) => sum + asEmbedText(chunk).length, 0);
  assert.match(String(errors[0]?.[0]), /note embeddings failed/);
  assert.match(String(errors[0]?.[0]), new RegExp(`missing=40 embedded=32 inserted=32 chars=${chars}`));
  assert.ok(errors[0]?.[1] instanceof Error);
  assert.deepEqual(errors[0]?.[2], { missing: 40, embedded: 32, inserted: 32, chars });
});

test("with nothing missing, the same single hybrid result and phase keys as before", async () => {
  resetStub({ haveAll: true });
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() =>
    relevantFor(
      "lanterns",
      [{ path: "notes/lights.md", content: "# Lights\n- The lanterns glow on the porch every evening." }],
      {
        sessionId: "test-session",
        signal: new AbortController().signal,
        queryEmbedding: Promise.resolve([1, 0]),
        phraseLookup: Promise.resolve(null),
        phases,
      },
    ),
  );
  assert.equal(errors.length, 0);
  assert.equal(
    result,
    "Notes from your memory that match this message, picked by meaning and keyword, so check they fit. " +
      "They're already here: use them directly instead of searching your notes for the same thing.\n" +
      "- notes/lights.md › Lights: - The lanterns glow on the porch every evening.",
  );
  assert.deepEqual(state.embedCalls, []);
  assert.deepEqual(state.inserts, []);
  assert.deepEqual(Object.keys(phases).sort(), ["db", "past", "vector"]);
});

test("without a pre-started query embedding, the query rides in the first slice and only chunks are inserted", async () => {
  resetStub();
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() =>
    matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      phases,
    }),
  );
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  // The query takes one of the first slice's 32 values, so 31 chunks land with it.
  assert.equal(state.embedCalls[0]?.[0], "lanterns");
  assert.deepEqual(state.embedCalls.map((values) => values.length), [32, 9]);
  assert.deepEqual(state.inserts.map((ids) => ids.length), [31, 9]);
  assert.deepEqual(Object.keys(phases).sort(), ["db", "embed", "vector"]);
});

test("once the signal fires after a slice lands, no further slices are started that turn", async () => {
  const controller = new AbortController();
  resetStub({
    onEmbedCall: (call) => {
      if (call === 1) controller.abort();
    },
  });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors } = await captureErrors(() =>
    matchNotes("lanterns", all, {
      vectors: true,
      signal: controller.signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases: {},
    }),
  );
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  assert.equal(state.embedCalls.length, 1);
  assert.deepEqual(state.inserts.map((ids) => ids.length), [32]);
});

test("a slice is not started when less than 1200ms of the vector deadline remains", async () => {
  // Freeze the clock matchNotes/similarity read, then jump it forward once the first
  // slice lands: 1400ms gone leaves 1100ms, under the 1200ms reserve, so the second
  // slice must not start this turn (and skipping it is not a failure: no log line).
  const realNow = Date.now;
  let now = realNow();
  resetStub({
    onEmbedCall: (call) => {
      if (call === 1) now += 1400;
    },
  });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  Date.now = () => now;
  let result: { hybrid: boolean } | undefined;
  let errors: unknown[][] = [];
  try {
    const captured = await captureErrors(() =>
      matchNotes("lanterns", all, {
        vectors: true,
        signal: new AbortController().signal,
        queryEmbedding: Promise.resolve([1, 0]),
        phases: {},
      }),
    );
    result = captured.result;
    errors = captured.errors;
  } finally {
    Date.now = realNow;
  }
  assert.equal(errors.length, 0);
  assert.equal(result?.hybrid, true);
  assert.equal(state.embedCalls.length, 1);
  assert.deepEqual(state.inserts.map((ids) => ids.length), [32]);
});
