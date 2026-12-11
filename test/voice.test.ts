// Offline check of the runtime voice store, the set_voice owner gate, and the voice trial window.
// Fake query and clock only: no Postgres and no gateway speech call, so speak's fallback to the
// built-in constants is read off current() returning null here instead of calling the gateway.
import assert from "node:assert/strict";
import { test } from "node:test";

import { VOICE_CANDIDATES, TRIAL_AT, TRIAL_WINDOW_MS, trialDue } from "../agent/lib/voice-trial.ts";
import { createVoiceStore, VOICE_TTL_MS } from "../agent/lib/voice.ts";
import setVoiceTool from "../agent/tools/set_voice.ts";

type Stored = { model: string; voice_id: string; updated_at: Date };

function fakeVoiceDb(initial: Stored | null) {
  let stored = initial;
  let nowMs = 1_700_000_000_000;
  const reads: string[] = [];
  const writes: unknown[][] = [];
  const query = async (text: string, values?: unknown[]) => {
    if (text.startsWith("insert into b_voice")) {
      writes.push(values ?? []);
      stored = { model: values![0] as string, voice_id: values![1] as string, updated_at: new Date(nowMs) };
      return { rows: [stored] };
    }
    reads.push(text);
    return { rows: stored ? [stored] : [] };
  };
  return {
    query,
    reads,
    writes,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

test("a missing row reads as null, so speak falls back to the built-in constants", async () => {
  const fake = fakeVoiceDb(null);
  const store = createVoiceStore(fake.query, fake.now);
  assert.equal(await store.current(), null);
  assert.equal(fake.reads.length, 1);
});

test("a throwing query resolves null instead of rejecting, and caches the null", async () => {
  let calls = 0;
  const store = createVoiceStore(
    async () => {
      calls += 1;
      throw new Error("db down");
    },
    () => 1_700_000_000_000,
  );
  const warns: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args);
  };
  try {
    assert.equal(await store.current(), null);
    assert.equal(await store.current(), null);
  } finally {
    console.warn = original;
  }
  assert.equal(calls, 1);
  assert.equal(warns.length, 1);
});

test("current() caches inside the TTL and reads again after it", async () => {
  const fake = fakeVoiceDb({ model: "m1", voice_id: "v1", updated_at: new Date(1_700_000_000_000) });
  const store = createVoiceStore(fake.query, fake.now);
  assert.deepEqual(await store.current(), { model: "m1", voiceId: "v1" });
  assert.deepEqual(await store.current(), { model: "m1", voiceId: "v1" });
  assert.equal(fake.reads.length, 1);

  fake.advance(VOICE_TTL_MS + 1);
  assert.deepEqual(await store.current(), { model: "m1", voiceId: "v1" });
  assert.equal(fake.reads.length, 2);
});

test("set() writes, returns the saved row, and clears the cache", async () => {
  const fake = fakeVoiceDb({ model: "m1", voice_id: "v1", updated_at: new Date(1_700_000_000_000) });
  const store = createVoiceStore(fake.query, fake.now);
  assert.deepEqual(await store.current(), { model: "m1", voiceId: "v1" });
  assert.equal(fake.reads.length, 1);

  const saved = await store.set({ model: "m2", voiceId: "v2" });
  assert.equal(saved.model, "m2");
  assert.equal(saved.voiceId, "v2");
  assert.ok(saved.updatedAt instanceof Date);
  assert.deepEqual(fake.writes, [["m2", "v2"]]);

  // The cache was cleared, so the next read goes back to the DB and sees the new voice.
  assert.deepEqual(await store.current(), { model: "m2", voiceId: "v2" });
  assert.equal(fake.reads.length, 2);
});

test("set() rejects an empty model or voice id without writing", async () => {
  const fake = fakeVoiceDb(null);
  const store = createVoiceStore(fake.query, fake.now);
  await assert.rejects(store.set({ model: "", voiceId: "v" }), /model/);
  await assert.rejects(store.set({ model: "   ", voiceId: "v" }), /model/);
  await assert.rejects(store.set({ model: "m", voiceId: "" }), /voiceId/);
  await assert.rejects(store.set({ model: "m", voiceId: "   " }), /voiceId/);
  assert.equal(fake.writes.length, 0);
});

// eve keeps the defineDynamic callback on its sentinel under this cross-instance symbol, with no
// public evaluator export (the same trick test/model-select.test.ts uses for the model resolver),
// so drive that resolver with a fake ctx and assert on what it returns.
const resolveTool = (setVoiceTool as unknown as Record<symbol, (ctx: never) => unknown>)[Symbol.for("eve.dynamic")];

const ctxFor = (role: string) =>
  ({
    session: { auth: { current: { attributes: { role } } } },
  }) as never;

test("set_voice is owner-only: null for a guest, a tool for the owner", async () => {
  assert.equal(typeof resolveTool, "function");
  assert.equal(await resolveTool(ctxFor("guest")), null);
  assert.ok(await resolveTool(ctxFor("owner")));
});

test("trialDue is true only inside the window and only when it has not already run", () => {
  const start = Date.parse(TRIAL_AT);
  assert.equal(trialDue(new Date(start - 1), false), false);
  assert.equal(trialDue(new Date(start), false), true);
  assert.equal(trialDue(new Date(start + 1000), false), true);
  assert.equal(trialDue(new Date(start + 1000), true), false);
  assert.equal(trialDue(new Date(start + TRIAL_WINDOW_MS), false), false);
  assert.equal(trialDue(new Date(start + TRIAL_WINDOW_MS + 1), false), false);
});

test("VOICE_CANDIDATES has three entries with non-empty model, voiceId, why and price", () => {
  assert.equal(VOICE_CANDIDATES.length, 3);
  assert.deepEqual(
    VOICE_CANDIDATES.map((c) => c.label),
    ["grok", "gemini", "voxtral"],
  );
  for (const candidate of VOICE_CANDIDATES) {
    assert.ok(candidate.model.trim());
    assert.ok(candidate.voiceId.trim());
    assert.ok(candidate.why.trim());
    assert.ok(candidate.price.trim());
  }
});
