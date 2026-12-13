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
  reach?: { sessions: number; latest: string | null };
  // Every requested chunk id is already in memory_chunk, with this embedding.
  haveAll?: boolean;
  embedding?: number[];
  // 1-based embedMany call that throws, to fail a later slice.
  failOnEmbedCall?: number;
  onEmbedCall?: (call: number) => void;
  // 1-based embedMany call that waits for this gate before resolving, to keep it slow.
  waitOnEmbedCall?: number;
  embedGate?: Promise<void>;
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
  if (s.cfg.waitOnEmbedCall === s.embedCalls.length) await s.cfg.embedGate;
  if (opts.abortSignal?.aborted) throw opts.abortSignal.reason ?? new Error("aborted");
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

const transcriptsStubSource = `
export async function related() { return []; }
export async function reach() {
  const s = globalThis.__recallStub;
  return s.cfg.reach ?? { sessions: 0, latest: null };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "ai") return { url: "recall-test:ai", shortCircuit: true };
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "recall-test:db", shortCircuit: true };
    if (/(^|\/)transcripts\.(js|ts)$/.test(specifier)) return { url: "recall-test:transcripts", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "recall-test:ai") return { format: "module", source: aiStubSource, shortCircuit: true };
    if (url === "recall-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    if (url === "recall-test:transcripts") return { format: "module", source: transcriptsStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { matchNotes, relevantFor, skipRecall, recallBudget, recallDepth } = await import("../agent/lib/recall.ts");

test("thanks don't even look up a phrase; exact shortcuts skip recall, requests do not", async () => {
  assert.equal(await skipRecall("Thank you!", () => assert.fail("lookup")), true);
  assert.equal(await skipRecall("lights", async () => ({ phrase: "lights", slug: "lights", args: {}, reply: "" })), true);
  assert.equal(await skipRecall("thanks, where are the lights?", async () => null), false);
  assert.ok(recallBudget("voice") < recallBudget("slack"));
});

const notes = [
  {
    path: "notes/lights.md",
    content: "# Lights\n- The lanterns glow on the porch every evening.\n- Coats are stored in the hallway closet.",
  },
];

const expected =
  "Notes from your memory that match this message, picked by keyword, so check they fit. " +
  "They're already here: use them directly instead of searching your notes for the same thing.\n" +
  "- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening.";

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

async function captureLogs<T>(run: () => Promise<T>) {
  const logs: unknown[][] = [];
  const errors: unknown[][] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => logs.push(args);
  console.error = (...args: unknown[]) => errors.push(args);
  let result: T;
  try {
    result = await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { result, errors, logs };
}

// The stub embedder and pool settle in microtasks, so one macrotask lets a started
// background slice finish without any real waiting.
async function flushFill() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const noteChunk = (i: number) => ({ path: `notes/note-${i}.md`, heading: "Lanterns", text: `lanterns note ${i}`, line: i + 1 });
test("routine commands omit past conversations; contextual questions expand the actual keyword selection", async () => {
  const all = Array.from({ length: 15 }, (_, i) => noteChunk(i));
  const opts = { vectors: false, signal: new AbortController().signal };
  const command = "turn on the lanterns";
  const historical = "what did we decide about the lanterns yesterday?";
  assert.equal(recallDepth(command).past, 0);
  assert.ok(recallDepth(historical).past > recallDepth("lanterns").past);
  assert.deepEqual(recallDepth("turn them on like last time"), recallDepth(historical));
  assert.equal((await matchNotes(command, all, opts)).picked.length, 4);
  assert.equal((await matchNotes(historical, all, opts)).picked.length, 12);
});

const asEmbedText = (chunk: { path: string; heading: string; text: string; line: number }) =>
  `${chunk.path}${chunk.heading ? ` › ${chunk.heading}` : ""}: ${chunk.text}`;
test("a stuck embedding cannot block keyword recall past cancellation", async () => {
  const controller = new AbortController();
  const { result } = await captureErrors(async () => {
    const pending = matchNotes("lanterns", [noteChunk(1)], {
      vectors: true,
      signal: controller.signal,
      queryEmbedding: new Promise(() => {}),
    });
    controller.abort();
    return pending;
  });
  assert.equal(result.hybrid, false);
  assert.deepEqual(result.picked, [noteChunk(1)]);
});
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

test("more missing chunks than one slice: one background slice fills and the turn scores from the cache alone", async () => {
  resetStub();
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const phases: Record<string, number> = {};
  const { result, errors, logs } = await captureLogs(async () => {
    const scored = await matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases,
    });
    await flushFill();
    return scored;
  });
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  // Nothing was cached when the turn scored, so every vector score was 0 this turn even
  // though the background slice has since inserted 32 chunks.
  assert.equal(result.picked.length, 0);
  // At most one slice per turn in the background; the rest is left for later turns.
  assert.deepEqual(
    state.embedCalls.map((values) => values.length),
    [32],
  );
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [32],
  );
  assert.equal(new Set(state.inserts.flat()).size, 32);
  assert.equal(logs.length, 1);
  const fillLog = JSON.parse(String(logs[0]?.[0]).replace("memory_fill ", "")) as { missing: number; inserted: number; ms: number };
  assert.equal(fillLog.missing, 40);
  assert.equal(fillLog.inserted, 32);
  assert.equal(typeof fillLog.ms, "number");
  assert.deepEqual(Object.keys(phases).sort(), ["db", "vector"]);
});

test("with a query vector in hand, scores return before a slow background embed resolves", async () => {
  let releaseEmbed!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseEmbed = resolve;
  });
  resetStub({ waitOnEmbedCall: 1, embedGate: gate });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors } = await captureLogs(async () => {
    const pending = matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases: {},
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flushFill();
    // The turn settled while the only embed call was still gated, with nothing inserted.
    assert.equal(settled, true);
    assert.deepEqual(
      state.embedCalls.map((values) => values.length),
      [32],
    );
    assert.deepEqual(state.inserts, []);
    releaseEmbed();
    const scored = await pending;
    await flushFill();
    return scored;
  });
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  assert.equal(result.picked.length, 0);
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [32],
  );
});

test("a failed background slice logs fill progress and the turn stays hybrid over the cached chunks", async () => {
  resetStub({ failOnEmbedCall: 1 });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors, logs } = await captureLogs(async () => {
    const scored = await matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases: {},
    });
    await flushFill();
    return scored;
  });
  // Not keyword-only and not a throw: the query vector was already in hand, so the turn
  // scored from the cache alone. Nothing was cached and the failed slice inserted
  // nothing, so its chunks scored 0 and none are picked.
  assert.equal(result.hybrid, true);
  assert.equal(result.picked.length, 0);
  assert.equal(state.embedCalls.length, 1);
  assert.deepEqual(state.inserts, []);
  assert.equal(logs.length, 0);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]?.[0]), /memory_fill failed missing=40 inserted=0 chars=0 ms=\d+/);
  assert.ok(errors[0]?.[1] instanceof Error);
  assert.deepEqual(errors[0]?.[2], { missing: 40, embedded: 0, inserted: 0, chars: 0 });
});

test("without a pre-started embedding, a failed background slice leaves the awaited first slice inserted and the turn hybrid over it", async () => {
  resetStub({ failOnEmbedCall: 2 });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors } = await captureLogs(async () => {
    const scored = await matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      phases: {},
    });
    await flushFill();
    return scored;
  });
  // The awaited first slice (query plus 31 chunks) landed before scoring, so the turn
  // recalls from those chunks; the failed background slice only loses its own chunks.
  assert.equal(result.hybrid, true);
  assert.ok(result.picked.length > 0);
  assert.ok(result.picked.every((chunk) => all.slice(0, 31).includes(chunk)));
  assert.deepEqual(
    state.embedCalls.map((values) => values.length),
    [32, 9],
  );
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [31],
  );
  assert.equal(errors.length, 1);
  const chars = all.slice(0, 31).reduce((sum, chunk) => sum + asEmbedText(chunk).length, 0);
  assert.match(String(errors[0]?.[0]), /memory_fill failed/);
  assert.match(String(errors[0]?.[0]), new RegExp(`missing=40 inserted=31 chars=${chars} ms=\\d+`));
  assert.ok(errors[0]?.[1] instanceof Error);
  assert.deepEqual(errors[0]?.[2], { missing: 40, embedded: 31, inserted: 31, chars });
});

test("with nothing missing, the same single hybrid result and phase keys as before", async () => {
  resetStub({ haveAll: true });
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() =>
    relevantFor("lanterns", [{ path: "notes/lights.md", content: "# Lights\n- The lanterns glow on the porch every evening." }], {
      sessionId: "test-session",
      signal: new AbortController().signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phraseLookup: Promise.resolve(null),
      phases,
    }),
  );
  assert.equal(errors.length, 0);
  assert.equal(
    result,
    "Notes from your memory that match this message, picked by meaning and keyword, so check they fit. " +
      "They're already here: use them directly instead of searching your notes for the same thing.\n" +
      "- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening.",
  );
  assert.deepEqual(state.embedCalls, []);
  assert.deepEqual(state.inserts, []);
  assert.deepEqual(Object.keys(phases).sort(), ["db", "past", "vector"]);
});

test("without a pre-started query embedding, the query rides in the first slice and only chunks are inserted", async () => {
  resetStub();
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const phases: Record<string, number> = {};
  const { result, errors, logs } = await captureLogs(async () => {
    const scored = await matchNotes("lanterns", all, {
      vectors: true,
      signal: new AbortController().signal,
      phases,
    });
    await flushFill();
    return scored;
  });
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  // The query takes one of the first slice's 32 values, so 31 chunks land with it in the
  // awaited slice; the remaining 9 land in the one background slice.
  assert.equal(state.embedCalls[0]?.[0], "lanterns");
  assert.deepEqual(
    state.embedCalls.map((values) => values.length),
    [32, 9],
  );
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [31, 9],
  );
  assert.equal(logs.length, 1);
  const fillLog = JSON.parse(String(logs[0]?.[0]).replace("memory_fill ", "")) as { missing: number; inserted: number; ms: number };
  assert.equal(fillLog.missing, 40);
  // Cumulative for the turn: 31 from the awaited slice plus 9 from the background slice.
  assert.equal(fillLog.inserted, 40);
  assert.deepEqual(Object.keys(phases).sort(), ["db", "embed", "vector"]);
});

test("the turn signal firing during the background slice neither stops it nor starts another slice", async () => {
  const controller = new AbortController();
  resetStub({
    onEmbedCall: (call) => {
      if (call === 1) controller.abort();
    },
  });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  const { result, errors } = await captureLogs(async () => {
    const scored = await matchNotes("lanterns", all, {
      vectors: true,
      signal: controller.signal,
      queryEmbedding: Promise.resolve([1, 0]),
      phases: {},
    });
    await flushFill();
    return scored;
  });
  // The background slice runs on its own timeout, not the turn signal: aborting the turn
  // mid slice does not stop its insert, and no second slice starts this turn regardless.
  assert.equal(errors.length, 0);
  assert.equal(result.hybrid, true);
  assert.equal(state.embedCalls.length, 1);
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [32],
  );
});

test("on the no query vector path, a slice is not started when less than 1200ms of the vector deadline remains", async () => {
  // Freeze the clock matchNotes/similarity read, then jump it forward during the awaited
  // first slice: 1400ms gone leaves 1100ms, under the 1200ms reserve, so the background
  // slice must not start this turn (and skipping it is not a failure: no log line). The
  // first slice itself is exempt from the reserve, as before, because it produces the
  // query vector.
  const realNow = Date.now;
  let now = realNow();
  resetStub({
    onEmbedCall: (call) => {
      if (call === 1) now += 1400;
    },
  });
  const all = Array.from({ length: 40 }, (_, i) => noteChunk(i));
  Date.now = () => now;
  let result: { hybrid: boolean; picked: unknown[] } | undefined;
  let errors: unknown[][] = [];
  let logs: unknown[][] = [];
  try {
    const captured = await captureLogs(() =>
      matchNotes("lanterns", all, {
        vectors: true,
        signal: new AbortController().signal,
        phases: {},
      }),
    );
    result = captured.result;
    errors = captured.errors;
    logs = captured.logs;
  } finally {
    Date.now = realNow;
  }
  assert.equal(errors.length, 0);
  assert.equal(logs.length, 0);
  assert.equal(result?.hybrid, true);
  assert.ok((result?.picked ?? []).length > 0);
  assert.ok((result?.picked ?? []).every((chunk) => all.slice(0, 31).includes(chunk as (typeof all)[number])));
  assert.equal(state.embedCalls.length, 1);
  assert.deepEqual(
    state.inserts.map((ids) => ids.length),
    [31],
  );
});

test("the depth line is absent when reach finds no other sessions, and each picked chunk is one pointer line", async () => {
  resetStub();
  const phases: Record<string, number> = {};
  const { result } = await captureErrors(() =>
    relevantFor("lanterns glow porch", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      queryEmbedding: rejectedEmbedding(),
      phraseLookup: Promise.resolve(null),
      phases,
    }),
  );
  assert.equal(typeof phases.reach, "number");
  assert.equal(result.includes("The raw record is deeper here"), false);
  const lines = result.split("\n");
  const pointerLines = lines.filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(pointerLines, ["- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening."]);
});

test("the depth line names the other sessions when reach finds them, directly after the picked lines", async () => {
  resetStub({ reach: { sessions: 6, latest: "2026-12-11T12:00:00.000Z" } });
  const phases: Record<string, number> = {};
  const { result } = await captureErrors(() =>
    relevantFor("lanterns glow porch", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      queryEmbedding: rejectedEmbedding(),
      phraseLookup: Promise.resolve(null),
      phases,
    }),
  );
  assert.equal(typeof phases.reach, "number");
  const depth =
    "The raw record is deeper here: 6 other sessions mention this (latest 2026-12-11). Use memory__search_conversations or memory__read_log_window to read them.";
  assert.ok(result.includes(depth));
  assert.ok(result.includes(`- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening.\n${depth}`));
});

test("a note with no headings renders its pointer without heading parens", async () => {
  resetStub();
  const { result } = await captureErrors(() =>
    relevantFor("lanterns glow porch", [{ path: "notes/plain.md", content: "- The lanterns glow on the porch every evening." }], {
      sessionId: "test-session",
      signal: new AbortController().signal,
      queryEmbedding: rejectedEmbedding(),
      phraseLookup: Promise.resolve(null),
      phases: {},
    }),
  );
  const lines = result.split("\n").filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(lines, ["- notes/plain.md:1 - The lanterns glow on the porch every evening."]);
  assert.equal(lines[0]?.startsWith("- notes/plain.md:1 "), true);
});
