// Runs recall offline: no network, database, or GitHub. The BGE runtime, the `./db.js` pool,
// transcripts and the memory repo are module hooks (as in journal.test.ts): the fake pool answers
// the BGE index queries from the configured scores and the saved-phrase lookup from the configured
// rows, and the said text is short enough that transcripts.related returns [] before touching the
// database.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";

// The stubbed runtime stands in for a packaged model.
process.env.B_MEMORY_EMBEDDING = "bge";
process.env.B_OWNER_SLACK_ID = "UOWNER";
process.env.B_OWNER_WHATSAPP = "+12085550123";

type StubConfig = {
  // BGE cosine per requested chunk, in order.
  bge?: number[];
  // How many of the requested chunks the BGE index holds; all by default.
  bgeIndexed?: number;
  // The index lookup never answers.
  bgeHang?: boolean;
  reach?: { sessions: number; latest: string | null };
  // The saved phrases the ability lookup finds.
  phrases?: { phrase: string; slug: string; args: object; reply: string; disabled_at: null }[];
  // The memory repo's listing waits for this before it answers.
  listing?: Promise<void>;
};

const state = { cfg: {} as StubConfig, notes: [] as { path: string; content: string }[] };
(globalThis as any).__recallStub = state;

function resetStub(cfg: StubConfig = {}) {
  state.cfg = cfg;
}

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
      if (sql.includes("from ability_phrase")) return { rows: (s.cfg.phrases ?? []).filter((row) => params.includes(row.phrase)) };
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
export async function ownerElsewhere() { return null; }
`;

const repoStubSource = `
export async function listFiles() {
  const s = globalThis.__recallStub;
  await s.cfg.listing;
  return s.notes.map((note, i) => ({ path: note.path, size: note.content.length, sha: String(i) }));
}
export async function readListed(files) {
  const s = globalThis.__recallStub;
  return files.map((file) => s.notes.find((note) => note.path === file.path));
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("/bge-base-v1.5/runtime.mjs")) return { url: "recall-test:bge", shortCircuit: true };
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "recall-test:db", shortCircuit: true };
    if (/(^|\/)transcripts\.(js|ts)$/.test(specifier)) return { url: "recall-test:transcripts", shortCircuit: true };
    if (/(^|\/)memory-repo\.(js|ts)$/.test(specifier)) return { url: "recall-test:repo", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "recall-test:bge") {
      const source = `export let ready = false; export async function embed() { return [1, 0]; } export function warm() { ready = true; }`;
      return { format: "module", source, shortCircuit: true };
    }
    if (url === "recall-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    if (url === "recall-test:transcripts") return { format: "module", source: transcriptsStubSource, shortCircuit: true };
    if (url === "recall-test:repo") return { format: "module", source: repoStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { gatherFor, matchNotes, recallTurn, renderRecall, skipRecall, recallBudget, recallDepth } =
  await import("../agent/lib/memory/recall.ts");
const { willDispatch } = await import("../agent/lib/abilities/dispatch.ts");
const { messageText, turnText } = await import("../agent/lib/said.ts");
const warmWorker = async () => (await import("recall-test:bge" as string)).warm();

// What a turn's recall does with a message and the notes it read: gather, then render for the session.
async function recalled(said: string, from: { path: string; content: string }[], phases: Record<string, number> = {}) {
  const found = await gatherFor(said, from, { excludeSession: "test-session", signal: new AbortController().signal, phases });
  return renderRecall(found, "test-session");
}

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

// The JSON of every `name {…}` log line a run wrote.
async function captureLogs(name: string, run: () => Promise<unknown>) {
  const lines: Record<string, unknown>[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    const line = String(args[0]);
    if (line.startsWith(`${name} `)) lines.push(JSON.parse(line.slice(name.length + 1)));
  };
  try {
    await run();
  } finally {
    console.log = originalLog;
  }
  return lines;
}

const noteChunk = (i: number) => ({ path: `notes/note-${i}.md`, heading: "Lanterns", text: `lanterns note ${i}`, line: i + 1 });

// The worker stays cold until the BGE tests below warm it, as on a fresh instance.
test("a cold BGE worker leaves recall to keywords without an error", async () => {
  resetStub({ bge: [0.9] });
  const phases: Record<string, number> = {};
  const { result, errors } = await captureErrors(() => recalled("lanterns", notes, phases));
  assert.equal(result, expected);
  assert.deepEqual(errors, []);
  assert.equal(phases.bge, 0);
  assert.equal(typeof phases.vector, "number");
  assert.equal(typeof phases.past, "number");
});

const owner = (authenticator: string, principalId: string, attributes: object = {}) => ({
  authenticator,
  principalId,
  attributes: { role: "owner", ...attributes },
});
const slackDm = owner("slack", "UOWNER", { directCommand: "yes" });
const whatsapp = owner("whatsapp", "+12085550123");

test("dispatch can fire only for the owner's direct Slack or voice command, an eval, or a routine", () => {
  assert.equal(willDispatch(slackDm, "lanterns"), true);
  assert.equal(willDispatch(owner("slack", "UOWNER", { via: "voice", directCommand: "yes" }), "lanterns"), true);
  assert.equal(willDispatch(owner("slack", "UOWNER", { via: "eval" }), "lanterns"), true);
  assert.equal(willDispatch(owner("slack", "UOWNER", { via: "routine" }), '[replay ability] lights {"power":"on"}'), true);
  // Every other way the owner reaches b is answered by the model.
  assert.equal(willDispatch(whatsapp, "lanterns"), false);
  assert.equal(willDispatch(owner("slack", "UOWNER"), "lanterns"), false, "a channel thread, not a DM");
  assert.equal(willDispatch(owner("slack", "UOWNER", { via: "mcp", directCommand: "yes" }), "lanterns"), false);
  assert.equal(willDispatch(owner("slack", "UGUEST", { directCommand: "yes" }), "lanterns"), false);
  assert.equal(willDispatch(null, "lanterns"), false);
  // Words dispatch never matches: several messages or files (no text), a quote, a second line.
  assert.equal(willDispatch(slackDm, null), false);
  assert.equal(willDispatch(slackDm, '"lanterns"'), false);
  assert.equal(willDispatch(slackDm, "lanterns\nand the porch"), false);
});

test("recall and dispatch read the same words from a turn", () => {
  const texts = [
    "lanterns",
    "<slack_message>\n<content>\nlanterns\n</content>\n</slack_message>",
    "[Your owner just said (on the speaker):]\n<content>\nlanterns\n</content>",
    "[Live phone call: answer in a sentence.]\n<content>\nlanterns\n</content>",
    "quoting <content>lanterns</content> back",
  ];
  for (const text of texts) {
    const said = turnText([{ kind: "text", text }]);
    assert.equal(messageText([{ role: "user", content: text }]), said, text);
    assert.equal(messageText([{ role: "user", content: [{ type: "text", text }] }]), said, text);
  }
  assert.deepEqual(
    texts.map((text) => messageText([{ role: "user", content: text }])),
    ["lanterns", "lanterns", "lanterns", null, null],
  );
  // Two messages, or one with a file, are never a command.
  assert.equal(messageText([...Array(2)].map(() => ({ role: "user", content: "lanterns" }))), null);
  const withFile = [
    { type: "text", text: "lanterns" },
    { type: "file", data: "" },
  ];
  assert.equal(messageText([{ role: "user", content: withFile }]), null);
});

// What memory.ts passes recallTurn for one plain message from this caller.
const turn = (caller: ReturnType<typeof owner>, app: string, said: string) => ({
  signal: new AbortController().signal,
  said,
  sessionId: "test-session",
  turnId: "turn-1",
  app,
  oneOnOne: true,
  plain: said,
  command: willDispatch(caller, said) ? said : null,
});

test("a known command skips recall only on a turn dispatch will answer, and keeps its notes everywhere else", async () => {
  resetStub({ phrases: [{ phrase: "lanterns", slug: "lights", args: {}, reply: "", disabled_at: null }] });
  state.notes = notes;
  // Dispatch runs the ability without a model, so nothing would read the recall.
  const lines = await captureLogs("memory_recall", async () => assert.equal(await recallTurn(turn(slackDm, "slack", "lanterns")), null));
  assert.equal((lines[0]!.phases as Record<string, number>).skipped, 1);
  // On WhatsApp the model answers the same words, with the same notes any other message gets.
  const messages = await recallTurn(turn(whatsapp, "whatsapp", "lanterns"));
  assert.deepEqual(
    messages?.map((message) => message.id),
    ["memory-repo", "memory-relevant", "memory-people", "memory-elsewhere"],
  );
  assert.equal(messages?.find((message) => message.id === "memory-relevant")?.content, expected);
  // A thanks needs no recall anywhere.
  assert.equal(await recallTurn(turn(whatsapp, "whatsapp", "thank you!")), null);
});

test("recall started ahead skips a known command only where the turn can dispatch it", async () => {
  resetStub({ phrases: [{ phrase: "lanterns", slug: "lights", args: {}, reply: "", disabled_at: null }] });
  state.notes = notes;
  const { recallAhead } = await import("../agent/lib/memory/recall-ahead.ts");
  const lines = await captureLogs("memory_ahead", async () => {
    await recallAhead("voice", "lanterns", true);
    await recallAhead("slack", "lanterns", false);
    await recallAhead("whatsapp", "lanterns", true);
  });
  assert.deepEqual(
    lines.map(({ app, skipped }) => ({ app, skipped })),
    [
      { app: "voice", skipped: true },
      { app: "slack", skipped: false },
      { app: "whatsapp", skipped: false },
    ],
  );
});

test("a run started ahead by one bundle copy of the module is the one another copy's turn takes", async () => {
  // The eve bundler emits a copy of a module per chunk: a channel's copy starts the run and the
  // memory provider's copy takes it, so the runs in flight can't live in either copy's own scope.
  const channel = await import("../agent/lib/memory/recall-ahead.ts?copy=channel" as string);
  const provider = await import("../agent/lib/memory/recall-ahead.ts?copy=provider" as string);
  assert.notEqual(channel.recallAhead, provider.recallAhead, "two copies of the module");
  const listing = Promise.withResolvers<void>();
  resetStub({ listing: listing.promise });
  state.notes = notes;
  const runs = (globalThis as any).__b_recall_ahead__ as Map<string, unknown>;
  const turn = new AbortController();
  const started = channel.recallAhead("whatsapp", "lanterns", true);
  try {
    for (let i = 0; i < 1_000 && !runs.size; i++) await tick();
    assert.equal(runs.size, 1, "the run in flight is where every copy sees it");
    // The turn's words differ in case and punctuation, as eve's delivery of a channel's text does.
    const taken = await provider.takeAhead("whatsapp", true, "Lanterns!", turn.signal);
    assert.equal(taken?.alone, true, "the turn joins the run in flight instead of recalling again");
    assert.equal(runs.size, 0, "taken once");
    listing.resolve();
    const found = await taken.found;
    assert.equal(renderRecall(found.notes, "test-session"), expected);
  } finally {
    // A failure above must not leave the run or the turn's wait for it holding the process open.
    listing.resolve();
    turn.abort();
    await started;
  }
});

test("routine commands omit past conversations; contextual questions expand the actual keyword selection", async () => {
  const all = Array.from({ length: 15 }, (_, i) => noteChunk(i));
  const opts = { signal: new AbortController().signal };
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
  const run = () => matchNotes("lanterns", all, { signal: new AbortController().signal });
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
  const { picked, hybrid } = await matchNotes("where's the spare?", all, { signal: new AbortController().signal });
  assert.equal(hybrid, true);
  assert.ok(picked.includes(all[19]!), "the unindexed note is recalled");
});

test("literal device IDs beat close neighbors, while paraphrases beat repeated generic words", async () => {
  await warmWorker();
  const all = [
    { ...noteChunk(0), text: "room lights room lights light.h612e" },
    { ...noteChunk(1), text: "Cinema shades light.h612d" },
  ];
  const opts = { signal: new AbortController().signal };
  resetStub({ bge: [0.6, 0.48] });
  assert.equal((await matchNotes("light.h612d", all, opts)).picked[0], all[1]);
  resetStub({ bge: [0.59, 0.6] });
  assert.equal((await matchNotes("dim the room lights", all, opts)).picked[0], all[1]);
});

test("a stuck BGE index cannot block keyword recall past cancellation", async () => {
  await warmWorker();
  resetStub({ bge: [0.9], bgeHang: true });
  const controller = new AbortController();
  const pending = matchNotes("lanterns", [noteChunk(1)], { signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { picked: [noteChunk(1)], hybrid: false });
  // Without cancellation, the BGE timeout hands the turn to keywords.
  const startedAt = Date.now();
  assert.deepEqual(await matchNotes("lanterns", [noteChunk(1)], { signal: new AbortController().signal }), {
    picked: [noteChunk(1)],
    hybrid: false,
  });
  assert.ok(Date.now() - startedAt < 2_000);
});

test("a BGE answer renders as picked by meaning and keyword", async () => {
  await warmWorker();
  resetStub({ bge: [0.8, 0.1] });
  const { result, errors } = await captureErrors(() => recalled("lanterns", notes));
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
  const { result } = await captureErrors(() => recalled("lanterns glow porch", notes, phases));
  assert.equal(typeof phases.reach, "number");
  assert.equal(result.includes("The raw record is deeper here"), false);
  const pointerLines = result.split("\n").filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(pointerLines, ["- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening."]);
});

test("the depth line names the other sessions when reach finds them, directly after the picked lines", async () => {
  resetStub({ reach: { sessions: 6, latest: "2026-12-11T12:00:00.000Z" } });
  const phases: Record<string, number> = {};
  const { result } = await captureErrors(() => recalled("lanterns glow porch", notes, phases));
  assert.equal(typeof phases.reach, "number");
  const depth =
    "The raw record is deeper here: 6 other sessions mention this (latest 2026-12-11). Use memory__search_conversations or memory__read_log_window to read them.";
  assert.ok(result.includes(depth));
  assert.ok(result.includes(`- notes/lights.md:2 (Lights) - The lanterns glow on the porch every evening.\n${depth}`));
});

test("a note with no headings renders its pointer without heading parens", async () => {
  resetStub();
  const { result } = await captureErrors(() =>
    recalled("lanterns glow porch", [{ path: "notes/plain.md", content: "- The lanterns glow on the porch every evening." }]),
  );
  const lines = result.split("\n").filter((line) => line.startsWith("- notes/"));
  assert.deepEqual(lines, ["- notes/plain.md:1 - The lanterns glow on the porch every evening."]);
});
