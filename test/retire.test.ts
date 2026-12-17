// Retirement is the part of memory that stops a stale claim from being recalled next to its own
// correction, so these tests are about the two ways it can go wrong: deleting the wrong line, or
// leaving the dead claim somewhere recall can still pick it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { recallable } from "../agent/lib/memory/recall.ts";
import { ARCHIVE_HEADER, archivePathFor, citations, isArchived, planRetire } from "../agent/lib/memory/retire.ts";

const at = "2026-12-11T07:41:00.000Z";

const base = {
  path: "lessons.md",
  at,
  why: "the connector was created once on 2026-12-09 and never re-created; the churn was a per-principal grant",
  replacedBy: "grants are per principal; the connector itself persists across deploys",
};

test("a correction replaces the live line in place, with source and archived original", () => {
  const replacementLine = `- corrected fact (corrected ${at}, voice:owner (phone call), session sess_2)`;
  const input = { ...base, content: "# Facts\n- old fact\n- another", archive: null, claim: "old fact", replacementLine };
  const plan = planRetire(input);
  assert.equal(plan.content, `# Facts\n${replacementLine}\n- another`);
  assert.match(plan.archive, /old fact/);
  assert.deepEqual(citations(replacementLine), [{ kind: "corrected", date: "2026-12-11", sessionId: "sess_2" }]);
  assert.deepEqual(citations("unsourced"), []);
  assert.throws(() => planRetire({ ...input, replacementLine: "one\ntwo" }));
});

test("a retired line leaves the live file and lands in the archive, dated, with why and what replaced it", () => {
  const content = "# Lessons\n\n- Vercel Connect grants don't persist across deploys.\n- Ask for the sha before writing.\n";
  const plan = planRetire({ ...base, content, archive: null, claim: "grants don't persist" });

  assert.equal(plan.content, "# Lessons\n\n- Ask for the sha before writing.\n");
  assert.equal(plan.removed, "- Vercel Connect grants don't persist across deploys.");
  assert.equal(plan.line, 3);
  // The stale twin can never be picked beside the correction again: it is not in the live file.
  assert.equal(plan.content.includes("grants don't persist"), false);
  assert.match(plan.archive, /^# Retired notes\n/);
  assert.match(plan.archive, /\n## 2026-12-11 07:41 UTC · retired from lessons\.md:3\n/);
  assert.match(plan.archive, /- claim: Vercel Connect grants don't persist across deploys\./);
  assert.match(plan.archive, /- wrong because: the connector was created once/);
  assert.match(plan.archive, /- replaced by: grants are per principal/);
  assert.match(plan.archive, /Nothing in this folder is current/);
});

test("the second retirement goes to the top and the header is not repeated", () => {
  const first = planRetire({ ...base, content: "- one claim here\n- two claims here\n", archive: null, claim: "one claim" });
  const second = planRetire({
    ...base,
    content: first.content,
    archive: first.archive,
    claim: "two claims",
    why: "it was never true",
    replacedBy: "nothing",
    at: "2026-12-12T09:00:00.000Z",
  });
  assert.equal(second.archive.match(/# Retired notes/g)?.length, 1);
  assert.ok(second.archive.indexOf("2026-12-12") < second.archive.indexOf("2026-12-11"));
  assert.equal(second.content.trim(), "");
});

test("a claim matching no line, or more than one, is refused instead of guessed", () => {
  const content = "- the printer is on 192.168.0.9\n- the printer is on 192.168.0.10\n";
  assert.throws(() => planRetire({ ...base, content, archive: null, claim: "scanner" }), /No line in lessons\.md contains/);
  assert.throws(() => planRetire({ ...base, content, archive: null, claim: "the printer is on" }), /2 lines in lessons\.md contain/);
});

test("a heading is never retired, and nothing retires without a reason or a replacement", () => {
  const content = "## Shipped 2026-12-09\n\n- a bullet\n";
  assert.throws(() => planRetire({ ...base, content, archive: null, claim: "Shipped 2026-12-09" }), /is a heading/);
  assert.throws(() => planRetire({ ...base, content, archive: null, claim: "a bullet", why: "" }), /why the claim is dead/);
  assert.throws(() => planRetire({ ...base, content, archive: null, claim: "a bullet", replacedBy: "" }), /what replaces it/);
  assert.throws(
    () => planRetire({ ...base, path: "archive/lessons.md", content, archive: null, claim: "a bullet" }),
    /not an archive entry/,
  );
});

test("archive material is never recallable, and top-level and dream/audit/optimizer bookkeeping stay out too", () => {
  assert.equal(recallable("people/U08R4KDL6UF.md"), true);
  assert.equal(recallable("projects/raygen-phone-voice.md"), true);
  assert.equal(recallable("lessons.md"), false);
  assert.equal(recallable("archive/lessons.md"), false);
  assert.equal(recallable("archive/people/U08R4KDL6UF.md"), false);
  assert.equal(recallable("dream/notes.md"), false);
  assert.equal(recallable("audit/ledger.md"), false);
  assert.equal(recallable("optimizer/ledger.md"), false);
  assert.equal(isArchived("archive"), true);
});

test("the archive path mirrors the live path", () => {
  assert.equal(archivePathFor("lessons.md"), "archive/lessons.md");
  assert.equal(archivePathFor("people/U08R4KDL6UF.md"), "archive/people/U08R4KDL6UF.md");
  assert.ok(ARCHIVE_HEADER.startsWith("# Retired notes"));
});
