// Offline check of flush()'s journal_flush log line. Flush imports the ai package and the memory
// repo dynamically, so both are stubbed with module hooks (node:test's mock.module needs a flag
// the test command does not pass). No network, database, or GitHub is touched.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

type StubConfig = {
  aiResult?: unknown;
  aiError?: unknown;
  file?: { path: string; content: string; sha: string } | null;
  readError?: unknown;
  writeErrors?: unknown[];
  writeResult?: { commit: string };
};

type StubState = {
  cfg: StubConfig;
  aiCalls: any[];
  readCalls: number;
  writeCalls: any[];
};

const state: StubState = { cfg: {}, aiCalls: [], readCalls: 0, writeCalls: [] };
(globalThis as any).__journalFlushStub = state;

function resetStub(cfg: StubConfig = {}) {
  state.cfg = cfg;
  state.aiCalls.length = 0;
  state.readCalls = 0;
  state.writeCalls.length = 0;
  // Cases stay independent: a real flush in one test must not cool down the next.
  __resetFlushCooldowns();
}

const aiStubSource = `
export async function generateText(opts) {
  const s = globalThis.__journalFlushStub;
  s.aiCalls.push(opts);
  if (s.cfg.aiError) throw s.cfg.aiError;
  return s.cfg.aiResult ?? { text: "- stub bullet", usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 } };
}
`;

const repoStubSource = `
export async function readFile(path, signal) {
  const s = globalThis.__journalFlushStub;
  s.readCalls += 1;
  if (s.cfg.readError) throw s.cfg.readError;
  return s.cfg.file ?? null;
}
export async function writeFile(path, content, message, sha, signal) {
  const s = globalThis.__journalFlushStub;
  s.writeCalls.push({ path, content, message, sha });
  const errors = s.cfg.writeErrors ?? [];
  if (errors.length) throw errors.shift();
  return s.cfg.writeResult ?? { commit: "abc1234" };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "ai") return { url: "journal-test:ai", shortCircuit: true };
    if (/memory-repo\.(js|ts)$/.test(specifier)) return { url: "journal-test:memory-repo", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "journal-test:ai") return { format: "module", source: aiStubSource, shortCircuit: true };
    if (url === "journal-test:memory-repo") return { format: "module", source: repoStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { flush, historyText, MAX_OUTPUT_TOKENS, FLUSH_COOLDOWN_MS, __resetFlushCooldowns } = await import("../agent/lib/journal.ts");

const session = { id: "s1", who: "tester" };
const shortMessages = [{ role: "user", content: "hi" }];
const longMessages = [{ role: "user", content: "x".repeat(3_000) }];

async function capture(run: () => Promise<unknown>) {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  let result: unknown;
  let error: unknown;
  let threw = false;
  try {
    result = await run();
  } catch (caught) {
    error = caught;
    threw = true;
  } finally {
    console.log = original;
  }
  return { lines, result, error, threw };
}

function parseFlush(lines: string[], index = 0): Record<string, unknown> {
  assert.ok(lines[index], `log line ${index}`);
  assert.ok(lines[index]!.startsWith("journal_flush "), lines[index]);
  return JSON.parse(lines[index]!.slice("journal_flush ".length)) as Record<string, unknown>;
}

function assertTiming(parsed: Record<string, unknown>) {
  assert.equal(typeof parsed.ms, "number");
  assert.ok((parsed.ms as number) >= 0);
}

test("short text logs outcome short without a model call and returns null", async () => {
  resetStub();
  const { lines, result, threw } = await capture(() => flush(session, shortMessages));
  assert.equal(threw, false);
  assert.equal(result, null);
  assert.equal(lines.length, 1);
  const parsed = parseFlush(lines);
  assertTiming(parsed);
  assert.equal(parsed.chars, historyText(shortMessages).length);
  assert.equal(parsed.outcome, "short");
  assert.ok(!("modelMs" in parsed), "no modelMs without a model call");
  assert.ok(!("writeMs" in parsed), "no writeMs without a write");
  assert.ok(!("inputTokens" in parsed), "no token usage without a model call");
  assert.equal(state.aiCalls.length, 0);
  assert.equal(state.writeCalls.length, 0);
});

test("saved path logs ms, chars, outcome, timings and tokens, and returns the write result", async () => {
  resetStub();
  const { lines, result, threw } = await capture(() => flush(session, longMessages));
  assert.equal(threw, false);
  assert.deepEqual(result, { commit: "abc1234" });
  assert.equal(lines.length, 1);
  const parsed = parseFlush(lines);
  assertTiming(parsed);
  assert.equal(parsed.chars, historyText(longMessages).length);
  assert.equal(parsed.outcome, "saved");
  assert.equal(typeof parsed.modelMs, "number");
  assert.equal(typeof parsed.writeMs, "number");
  assert.equal(parsed.inputTokens, 11);
  assert.equal(parsed.outputTokens, 2);
  assert.equal(parsed.totalTokens, 13);

  assert.equal(state.aiCalls.length, 1);
  assert.equal(state.aiCalls[0].model, "deepseek/deepseek-v4.1-flash");
  assert.equal(state.aiCalls[0].prompt, historyText(longMessages));
  assert.ok(state.aiCalls[0].abortSignal instanceof AbortSignal);
  assert.match(String(state.aiCalls[0].system), /NOTHING/);

  assert.equal(state.writeCalls.length, 1);
  assert.match(state.writeCalls[0].path, /^journal\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(state.writeCalls[0].message, "Journal: what session s1 found before compaction");
  assert.equal(state.writeCalls[0].sha, undefined);
  assert.match(state.writeCalls[0].content, /- stub bullet/);
  assert.match(state.writeCalls[0].content, /tester, session s1/);
});

test("saved path appends to an existing journal file with its sha", async () => {
  resetStub({ file: { path: "journal/x.md", content: "# Journal x\n\nold entry\n", sha: "sha1" } });
  const { lines, result } = await capture(() => flush(session, longMessages));
  assert.deepEqual(result, { commit: "abc1234" });
  assert.equal(parseFlush(lines).outcome, "saved");
  assert.equal(state.writeCalls[0].sha, "sha1");
  assert.match(state.writeCalls[0].content, /^# Journal x\n\nold entry\n\n## /);
  assert.match(state.writeCalls[0].content, /- stub bullet/);
});

test("a NOTHING or empty reply logs outcome nothing and writes nothing", async () => {
  resetStub({ aiResult: { text: "NOTHING", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } });
  const first = await capture(() => flush(session, longMessages));
  assert.equal(first.result, null);
  assert.equal(first.lines.length, 1);
  const parsed = parseFlush(first.lines);
  assertTiming(parsed);
  assert.equal(parsed.chars, historyText(longMessages).length);
  assert.equal(parsed.outcome, "nothing");
  assert.equal(typeof parsed.modelMs, "number");
  assert.ok(!("writeMs" in parsed), "no writeMs when nothing was written");
  assert.equal(parsed.inputTokens, 5);
  assert.equal(parsed.outputTokens, 1);
  assert.equal(parsed.totalTokens, 6);
  assert.equal(state.readCalls, 0);
  assert.equal(state.writeCalls.length, 0);

  resetStub({ aiResult: { text: "  " } });
  const second = await capture(() => flush(session, longMessages));
  assert.equal(second.result, null);
  assert.equal(parseFlush(second.lines).outcome, "nothing");
  assert.equal(state.writeCalls.length, 0);
});

test("a 409 then 422 write failure is retried and then logs outcome saved", async () => {
  resetStub({
    writeErrors: [
      new Error("GitHub refused writing journal/x.md (HTTP 409): conflict"),
      new Error("GitHub refused writing journal/x.md (HTTP 422): stale sha"),
    ],
  });
  const { lines, result, threw } = await capture(() => flush(session, longMessages));
  assert.equal(threw, false);
  assert.deepEqual(result, { commit: "abc1234" });
  assert.equal(lines.length, 1);
  assert.equal(parseFlush(lines).outcome, "saved");
  assert.equal(typeof parseFlush(lines).writeMs, "number");
  assert.equal(state.readCalls, 3);
  assert.equal(state.writeCalls.length, 3);
});

test("a write failure that is not retryable logs outcome error and rethrows the same error", async () => {
  const boom = new Error("Writing journal/x.md failed: HTTP 500: boom");
  resetStub({ writeErrors: [boom] });
  const { lines, error, threw } = await capture(() => flush(session, longMessages));
  assert.equal(threw, true);
  assert.equal(error, boom);
  assert.equal(lines.length, 1);
  const parsed = parseFlush(lines);
  assertTiming(parsed);
  assert.equal(parsed.outcome, "error");
  assert.equal(parsed.chars, historyText(longMessages).length);
  assert.equal(typeof parsed.modelMs, "number");
  assert.equal(typeof parsed.writeMs, "number");
  assert.equal(parsed.inputTokens, 11);
  assert.equal(state.writeCalls.length, 1);
});

test("a model failure logs outcome error, rethrows the same error, and writes nothing", async () => {
  const boom = new Error("model unavailable");
  resetStub({ aiError: boom });
  const { lines, error, threw } = await capture(() => flush(session, longMessages));
  assert.equal(threw, true);
  assert.equal(error, boom);
  assert.equal(lines.length, 1);
  const parsed = parseFlush(lines);
  assertTiming(parsed);
  assert.equal(parsed.outcome, "error");
  assert.equal(parsed.chars, historyText(longMessages).length);
  assert.equal(typeof parsed.modelMs, "number");
  assert.ok(!("writeMs" in parsed), "no writeMs when the model failed");
  assert.ok(!("inputTokens" in parsed), "no token usage when the model failed");
  assert.equal(state.writeCalls.length, 0);
});

test("missing or undefined usage fields are omitted from the log line", async () => {
  resetStub({ aiResult: { text: "- bullet" } });
  const first = await capture(() => flush(session, longMessages));
  assert.deepEqual(first.result, { commit: "abc1234" });
  const parsedFirst = parseFlush(first.lines);
  assert.equal(parsedFirst.outcome, "saved");
  assert.ok(!("inputTokens" in parsedFirst));
  assert.ok(!("outputTokens" in parsedFirst));
  assert.ok(!("totalTokens" in parsedFirst));

  resetStub({ aiResult: { text: "- bullet", usage: { inputTokens: undefined, outputTokens: 2, totalTokens: undefined } } });
  const second = await capture(() => flush(session, longMessages));
  const parsedSecond = parseFlush(second.lines);
  assert.ok(!("inputTokens" in parsedSecond));
  assert.equal(parsedSecond.outputTokens, 2);
  assert.ok(!("totalTokens" in parsedSecond));
});

test("flush caps generation with maxOutputTokens MAX_OUTPUT_TOKENS", async () => {
  resetStub();
  const { lines } = await capture(() => flush(session, longMessages));
  assert.equal(state.aiCalls.length, 1);
  assert.equal(state.aiCalls[0].maxOutputTokens, MAX_OUTPUT_TOKENS);
  assert.equal(MAX_OUTPUT_TOKENS, 20_000);
  // The default stub result carries no finishReason, so no finish field is logged.
  assert.ok(!("finish" in parseFlush(lines)));
});

test("a result finished by length still appends its bullets and logs finish length", async () => {
  resetStub({
    aiResult: {
      text: "- capped bullet",
      finishReason: "length",
      usage: { inputTokens: 11, outputTokens: 20_000, totalTokens: 20_011 },
    },
  });
  const { lines, result, threw } = await capture(() => flush(session, longMessages));
  assert.equal(threw, false);
  assert.deepEqual(result, { commit: "abc1234" });
  const parsed = parseFlush(lines);
  assert.equal(parsed.outcome, "saved");
  assert.equal(parsed.finish, "length");
  assert.equal(parsed.outputTokens, 20_000);
  assert.equal(state.writeCalls.length, 1);
  assert.match(state.writeCalls[0].content, /- capped bullet/);
});

test("a throwing console.log never breaks the flush", async () => {
  resetStub();
  const original = console.log;
  console.log = () => {
    throw new Error("logger is down");
  };
  try {
    assert.equal(await flush(session, shortMessages), null);
    assert.deepEqual(await flush(session, longMessages), { commit: "abc1234" });
  } finally {
    console.log = original;
  }
});

test("a second flush for the same session within the cooldown returns null, logs cooldown and skips the model", async () => {
  resetStub();
  assert.equal(FLUSH_COOLDOWN_MS, 5 * 60_000);
  const first = await capture(() => flush(session, longMessages));
  assert.deepEqual(first.result, { commit: "abc1234" });
  assert.equal(parseFlush(first.lines).outcome, "saved");
  const readCallsAfterFirst = state.readCalls;
  const writeCallsAfterFirst = state.writeCalls.length;

  const second = await capture(() => flush(session, longMessages));
  assert.equal(second.threw, false);
  assert.equal(second.result, null);
  assert.equal(second.lines.length, 1);
  const parsed = parseFlush(second.lines);
  assertTiming(parsed);
  assert.equal(parsed.outcome, "cooldown");
  assert.equal(parsed.chars, 0);
  assert.ok(!("modelMs" in parsed), "no modelMs on the cooldown path");
  assert.ok(!("writeMs" in parsed), "no writeMs on the cooldown path");
  assert.equal(state.aiCalls.length, 1);
  assert.equal(state.readCalls, readCallsAfterFirst);
  assert.equal(state.writeCalls.length, writeCallsAfterFirst);
});

test("a different session flushes normally while the first session is still cooling down", async () => {
  resetStub();
  const other = { id: "s2", who: "tester" };
  const first = await capture(() => flush(session, longMessages));
  assert.deepEqual(first.result, { commit: "abc1234" });
  assert.equal(parseFlush(first.lines).outcome, "saved");

  const second = await capture(() => flush(other, longMessages));
  assert.equal(second.threw, false);
  assert.deepEqual(second.result, { commit: "abc1234" });
  assert.equal(parseFlush(second.lines).outcome, "saved");
  assert.equal(state.aiCalls.length, 2);
  assert.equal(state.writeCalls.length, 2);
});

test("after FLUSH_COOLDOWN_MS has elapsed the same session flushes again", async () => {
  resetStub();
  const originalNow = Date.now;
  let now = 1_000_000_000_000;
  Date.now = () => now;
  try {
    const first = await capture(() => flush(session, longMessages));
    assert.deepEqual(first.result, { commit: "abc1234" });
    assert.equal(parseFlush(first.lines).outcome, "saved");
    assert.equal(state.aiCalls.length, 1);

    now += FLUSH_COOLDOWN_MS;
    const second = await capture(() => flush(session, longMessages));
    assert.equal(second.threw, false);
    assert.deepEqual(second.result, { commit: "abc1234" });
    assert.equal(parseFlush(second.lines).outcome, "saved");
    assert.equal(state.aiCalls.length, 2);
    assert.equal(state.writeCalls.length, 2);
  } finally {
    Date.now = originalNow;
  }
});

test("a failed model call does not start a cooldown", async () => {
  const boom = new Error("model unavailable");
  resetStub({ aiError: boom });
  const first = await capture(() => flush(session, longMessages));
  assert.equal(first.threw, true);
  assert.equal(first.error, boom);
  assert.equal(parseFlush(first.lines).outcome, "error");
  assert.equal(state.aiCalls.length, 1);
  assert.equal(state.writeCalls.length, 0);

  // Clear only the stub, not the cooldown map: resetStub() would also clear cooldowns
  // and could mask a cooldown wrongly started by the failed call above.
  state.cfg = {};
  state.aiCalls.length = 0;
  state.readCalls = 0;
  state.writeCalls.length = 0;
  const second = await capture(() => flush(session, longMessages));
  assert.equal(second.threw, false);
  assert.deepEqual(second.result, { commit: "abc1234" });
  assert.equal(parseFlush(second.lines).outcome, "saved");
  assert.equal(state.aiCalls.length, 1);
  assert.equal(state.writeCalls.length, 1);
});
