// Runs relevantFor's embedding fallback offline: no network, database, or GitHub. The
// query embedding and phrase lookup are stubbed promises (as startQueryEmbedding /
// startPhraseLookup thread them in from turn start), and the said text is a single
// meaningful word, so transcripts.related returns [] before touching the database.
// Both paths below must produce byte-identical keyword-only content: the sequential
// version picked the same chunk by keyword when embeddings failed or were skipped.
import assert from "node:assert/strict";
import { test } from "node:test";

import { relevantFor } from "../agent/lib/recall.ts";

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
