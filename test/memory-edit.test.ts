// memory__edit takes the shapes DeepSeek actually sent, and several replacements in one call either
// all land or none do.
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyEdits, editInput } from "../agent/lib/memory/memory-edit.ts";

test("oldText/newText and an edits-only call parse to the same edit as old/new", () => {
  const plain = editInput.parse({ path: "a.md", old: "x", new: "y", why: "w" });
  assert.deepEqual(editInput.parse({ path: "a.md", oldText: "x", newText: "y", why: "w" }), plain);
  assert.deepEqual(editInput.parse({ path: "a.md", why: "w", edits: [{ oldText: "x", newText: "y" }] }), { ...plain, edits: [] });
  assert.equal(editInput.safeParse({ path: "a.md", old: "x", new: "y" }).success, false);
});

test("replacements apply in order to the text the earlier ones left, and a non-unique one fails them all", () => {
  const content = "# Notes\n- cursor: 10:00\n- open: #24";
  // The second replacement's text only exists after the first one has run.
  assert.equal(
    applyEdits("n.md", content, [
      { old: "cursor: 10:00", new: "cursor: 12:00 (was 10:00)" },
      { old: "(was 10:00)", new: "" },
      { old: "- open: #24", new: "- open: #24, #54" },
    ]),
    "# Notes\n- cursor: 12:00 \n- open: #24, #54",
  );
  assert.throws(
    () =>
      applyEdits("n.md", content, [
        { old: "cursor", new: "c" },
        { old: "-", new: "*" },
      ]),
    /Replacement 2's text appears 2 times in n\.md/,
  );
});
