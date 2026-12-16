import assert from "node:assert/strict";
import { test } from "node:test";

import { NOTE_CAP, ROOT_CAP, sizeLimitError } from "../agent/lib/memory/memory-limits.ts";

const text = (bytes: number) => "x".repeat(bytes);

test("a note may not grow past its cap, but a note already over it may always shrink", () => {
  const listing = [{ path: "projects/b.md", size: 60_000 }];
  assert.equal(sizeLimitError("projects/new.md", text(NOTE_CAP), listing), null);
  assert.match(sizeLimitError("projects/new.md", text(NOTE_CAP + 1), listing) ?? "", /over the 8000 cap/);
  // A consolidation that is still over the cap is progress, so it goes through.
  assert.equal(sizeLimitError("projects/b.md", text(20_000), listing), null);
  assert.match(sizeLimitError("projects/b.md", text(60_001), listing) ?? "", /Consolidate/);
  // Multi-byte text counts as bytes, the unit the listing reports.
  assert.notEqual(sizeLimitError("projects/new.md", "é".repeat(NOTE_CAP / 2 + 1), []), null);
});

test("top-level notes share one budget that SOUL.md and folders don't count against", () => {
  const listing = [
    { path: "README.md", size: 2_000 },
    { path: "lessons.md", size: 4_000 },
    { path: "standing.md", size: 3_000 },
    { path: "SOUL.md", size: 3_000 },
    { path: "projects/b.md", size: 7_000 },
  ];
  assert.equal(sizeLimitError("standing.md", text(ROOT_CAP - 6_000), listing), null);
  assert.match(sizeLimitError("standing.md", text(ROOT_CAP - 5_999), listing) ?? "", /top-level notes would total 10001/);
  // Under the 8,000 note cap on its own, but over the shared root budget.
  assert.notEqual(sizeLimitError("new-root.md", text(1_500), listing), null);
});

test("ledgers and retired material are not capped", () => {
  for (const path of ["archive/projects/b.md", "audit/ledger.md", "dream/notes.md", "optimizer/ledger.md", "journal/2026-12-14.md"]) {
    assert.equal(sizeLimitError(path, text(50_000), []), null, path);
  }
});
