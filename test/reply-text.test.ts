// Runs hasRealContent (agent/lib/slack/reply-text.ts) over empty, whitespace-only, and
// punctuation-only bodies, which b must never post, and over short real replies, which it must.
import assert from "node:assert/strict";
import { test } from "node:test";

import { hasRealContent } from "../agent/lib/slack/reply-text.ts";

test("empty, whitespace-only, and punctuation-only bodies have no real content", () => {
  for (const text of ["", " ", "...", "…", "… ", "...\n", "!!!", "-", "///", "---"]) {
    assert.equal(hasRealContent(text), false, JSON.stringify(text));
  }
});

test("bodies with a letter, a digit, or an emoji have real content", () => {
  for (const text of ["ok", "…ok", "👋", "42", "```js\nx\n```"]) {
    assert.equal(hasRealContent(text), true, JSON.stringify(text));
  }
});
