// Runs recall offline: no network, database, or GitHub. The BGE runtime, the `./db.js` pool and
// transcripts are module hooks (as in journal.test.ts): the fake pool answers the BGE index queries
// from the configured scores, and the said text is short enough that transcripts.related returns []
// before touching the database. `ai` is stubbed too, only to prove recall never calls a hosted
// embedding model: every test leaves its call log empty.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, test } from "node:test";

// The stubbed runtime stands in for a packaged model.
process.env.B_MEMORY_EMBEDDING = "bge";

type StubConfig = {
  // BGE cosine per requested chunk, in order.
  bge?: number[];
  // How many of the requested chunks the BGE index holds; all by default.
  bgeIndexed?: number;
  // The index lookup never answers.
  bgeHang?: boolean;
  reach?: { sessions: number; latest: string | null };
};

const state = { cfg: {} as StubConfig, embedCalls: [] as string[][] };
(globalThis as any).__recallStub = state;

function resetStub(cfg: StubConfig = {}) {
  state.cfg = cfg;
}

const aiStubSource = `
export async function embedMany(opts) {
  globalThis.__recallStub.embedCalls.push([...opts.values]);
  throw new Error("recall must not call a hosted embedding model");
}
export const embed = embedMany;
`;

const dbStubSource = `
export async function db() {
  const s = globalThis.__recallStub;
  return {
    async query(sql, params = []) {
      if (sql.includes("select id from memory_bge_base_v15")) {
        if (s.cfg.bgeHang) return new Promise(() => {});
        const ids = params[0];
        return { rows: ids.slice(0, s.cfg.bgeIndexed ?? ids.length).map((id) => ({ id })) };
      }
      if (sql.includes("insert into memory_bge_base_v15")) return { rows: [] };
      if (sql.includes("from memory_bge_base_v15")) {
        const ids = params.at(-1);
        return { rows: ids.map((id, i) => ({ id, score: s.cfg.bge[i] })) };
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
    if (specifier.endsWith("/bge-base-v1.5/runtime.mjs")) return { url: "recall-test:bge", shortCircuit: true };
    if (specifier === "ai") return { url: "recall-test:ai", shortCircuit: true };
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "recall-test:db", shortCircuit: true };
    if (/(^|\/)transcripts\.(js|ts)$/.test(specifier)) return { url: "recall-test:transcripts", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "recall-test:bge") {
      const source = `export let ready = false; export async function embed() { return [1, 0]; } export function warm() { ready = true; }`;
      return { format: "module", source, shortCircuit: true };
    }
    if (url === "recall-test:ai") return { format: "module", source: aiStubSource, shortCircuit: true };
    if (url === "recall-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    if (url === "recall-test:transcripts") return { format: "module", source: transcriptsStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { matchNotes, relevantFor, skipRecall, recallBudget, recallDepth } = await import("../agent/lib/recall.ts");
const warmWorker = async () => (await import("recall-test:bge" as string)).warm();

afterEach(() => assert.deepEqual(state.embedCalls, [], "no hosted embedding call"));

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

const noteChunk = (i: number) => ({ path: `notes/note-${i}.md`, heading: "Lanterns", text: `lanterns note ${i}`, line: i + 1 });

// The worker stays cold until the BGE tests below warm it, as on a fresh instance.
test("a cold BGE worker leaves recall to keywords without an error", async () => {
  resetStub({ bge: [0.9] });
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() =>
    relevantFor("lanterns", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      phraseLookup: Promise.resolve(null),
      phases,
    }),
  );
  assert.equal(result, expected);
  assert.deepEqual(errors, []);
  assert.equal(phases.bge, 0);
  assert.equal(typeof phases.vector, "number");
  assert.equal(typeof phases.past, "number");
});

test("a known phrase skips vectors and past conversations, with identical content", async () => {
  const phases: Record<string, number> = {};
  const result = await relevantFor("lanterns", notes, {
    sessionId: "test-session",
    signal: new AbortController().signal,
    phraseLookup: Promise.resolve({ phrase: "lanterns", slug: "lights", args: {}, reply: "" }),
    phases,
  });
  assert.equal(result, expected);
  assert.equal("vector" in phases, false);
  assert.equal("past" in phases, false);
});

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

test("BGE answers once warm and indexed; a thin index or an empty pick falls back to keywords", async () => {
  await warmWorker();
  resetStub({ bge: [0.59, 0.6] });
  const all = [noteChunk(0), { ...noteChunk(1), text: "Porch lighting" }];
  const run = () => matchNotes("lanterns", all, { signal: new AbortController().signal, vectors: true });
  // BGE's paraphrase beats the literal keyword match.
  assert.deepEqual(await run(), { picked: [all[1], all[0]], hybrid: true });
  // Nothing clears BGE's floor: keywords answer instead of an empty recall.
  state.cfg.bge = [0.3, 0.2];
  assert.deepEqual(await run(), { picked: [all[0]], hybrid: false });
  // With half the chunks unindexed BGE doesn't answer, so keywords do.
  state.cfg.bge = [0.59, 0.9];
  state.cfg.bgeIndexed = 1;
  assert.deepEqual(await run(), { picked: [all[0]], hybrid: false });
});

test("under BGE, a note not indexed yet is found by its words", async () => {
  await warmWorker();
  const all = [...Array.from({ length: 19 }, (_, i) => noteChunk(i)), { ...noteChunk(19), text: "Spare porch key lives upstairs" }];
  resetStub({ bge: [0.5, ...Array(18).fill(0.3)], bgeIndexed: 19 });
  // One rare shared word is enough keyword strength for an unindexed chunk.
  const { picked, hybrid } = await matchNotes("where's the spare?", all, { signal: new AbortController().signal, vectors: true });
  assert.equal(hybrid, true);
  assert.ok(picked.includes(all[19]!), "the unindexed note is recalled");
});

test("literal device IDs beat close neighbors, while paraphrases beat repeated generic words", async () => {
  await warmWorker();
  const all = [
    { ...noteChunk(0), text: "room lights room lights light.h612e" },
    { ...noteChunk(1), text: "Cinema shades light.h612d" },
  ];
  const opts = { vectors: true, signal: new AbortController().signal };
  resetStub({ bge: [0.6, 0.48] });
  assert.equal((await matchNotes("light.h612d", all, opts)).picked[0], all[1]);
  resetStub({ bge: [0.59, 0.6] });
  assert.equal((await matchNotes("dim the room lights", all, opts)).picked[0], all[1]);
});

test("a stuck BGE index cannot block keyword recall past cancellation", async () => {
  await warmWorker();
  resetStub({ bge: [0.9], bgeHang: true });
  const controller = new AbortController();
  const pending = matchNotes("lanterns", [noteChunk(1)], { vectors: true, signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { picked: [noteChunk(1)], hybrid: false });
  // Without cancellation, the BGE timeout hands the turn to keywords.
  const startedAt = Date.now();
  assert.deepEqual(await matchNotes("lanterns", [noteChunk(1)], { vectors: true, signal: new AbortController().signal }), {
    picked: [noteChunk(1)],
    hybrid: false,
  });
  assert.ok(Date.now() - startedAt < 2_000);
});

test("a BGE answer renders as picked by meaning and keyword", async () => {
  await warmWorker();
  resetStub({ bge: [0.8, 0.1] });
  const { result, errors } = await captureErrors(() =>
    relevantFor("lanterns", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      phraseLookup: Promise.resolve(null),
      phases: {},
    }),
  );
  assert.deepEqual(errors, []);
  assert.equal(
    result,
    "Notes from your memory that match this message, picked by meaning and keyword, so check they fit. " +
      "They're already here: use them directly instead of searching your notes for the same thing.\n" +
      "- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening.",
  );
});

test("the depth line is absent when reach finds no other sessions, and each picked chunk is one pointer line", async () => {
  resetStub();
  const phases: Record<string, number> = {};
  const { result } = await captureErrors(() =>
    relevantFor("lanterns glow porch", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
      phraseLookup: Promise.resolve(null),
      phases,
    }),
  );
  assert.equal(typeof phases.reach, "number");
  assert.equal(result.includes("The raw record is deeper here"), false);
  const pointerLines = result.split("\n").filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(pointerLines, ["- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening."]);
});

test("the depth line names the other sessions when reach finds them, directly after the picked lines", async () => {
  resetStub({ reach: { sessions: 6, latest: "2026-12-11T12:00:00.000Z" } });
  const phases: Record<string, number> = {};
  const { result } = await captureErrors(() =>
    relevantFor("lanterns glow porch", notes, {
      sessionId: "test-session",
      signal: new AbortController().signal,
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
      phraseLookup: Promise.resolve(null),
      phases: {},
    }),
  );
  const lines = result.split("\n").filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(lines, ["- notes/plain.md:1 - The lanterns glow on the porch every evening."]);
});
