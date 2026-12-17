// Offline check of the compaction summary model's env parsing: unset picks the cheap default,
// "off" or "" omits the model option so eve falls back to the turn's model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { compactionModelFromEnv, DEFAULT_COMPACTION_MODEL } from "../agent/lib/models/context-budget.ts";

test("unset B_COMPACTION_MODEL uses the default summary model", () => {
  assert.equal(compactionModelFromEnv(undefined), "deepseek/deepseek-v4.1-flash");
  assert.equal(DEFAULT_COMPACTION_MODEL, "deepseek/deepseek-v4.1-flash");
});

test("a custom B_COMPACTION_MODEL is used as given, trimmed", () => {
  assert.equal(compactionModelFromEnv("anthropic/claude-haiku-4.5"), "anthropic/claude-haiku-4.5");
  assert.equal(compactionModelFromEnv("  openai/gpt-5-mini  "), "openai/gpt-5-mini");
});

test('"off" or empty B_COMPACTION_MODEL omits the summary model', () => {
  assert.equal(compactionModelFromEnv("off"), undefined);
  assert.equal(compactionModelFromEnv("OFF"), undefined);
  assert.equal(compactionModelFromEnv(""), undefined);
  assert.equal(compactionModelFromEnv("   "), undefined);
});
