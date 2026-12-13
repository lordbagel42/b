// Tests the owner-facing rendering of a report status change: it is a short status update, not the
// instructions b gets in the conversation that filed the report. Pure string work, no Postgres rows:
// the Report shape is built by hand.
import assert from "node:assert/strict";
import { test } from "node:test";

import { STATUSES } from "../agent/lib/reports.ts";
import { conversationUpdate, NOTE_LIMIT, ownerUpdate, statusEmoji, trimNote } from "../agent/lib/report-update.ts";

type Report = Parameters<typeof ownerUpdate>[0];

// A number in the reserved 555 range, never a real person's.
const LONG_NOTE =
  "You were right: GitHub has no API, REST or GraphQL, that deletes PR edit revisions. Only the web UI does it, so no tool can fix this and nothing was built. Exact state: PR #45's current body is clean (a fake 555-0100 number). Two earlier revisions still hold the real number, from 00:24:56Z and 00:25:05Z. Six commits on outbound-allowlist still contain it: 98f6c43, 70f959f, 0b5712c, 28317cb, 08c2d54, ebb9a79. The tip is clean. I've asked raygen to delete the two revisions in the UI and to decide on the history rewrite, which needs a force-push. Don't push to that branch in the meantime.";

const report = (over: Partial<Report> = {}): Report =>
  ({
    id: "r_9ce7ba7636",
    kind: "bug",
    title: "the tool i have updates the body but has no way to touch the edit history",
    sessionId: "slack:D0CQMLNKJN9:",
    auth: null,
    status: "needs-info",
    note: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }) as Report;

test("every status has its own emoji, and none is a shortcode", () => {
  const emoji = STATUSES.map(statusEmoji);
  assert.equal(new Set(emoji).size, STATUSES.length, `statuses share an emoji: ${emoji.join(" ")}`);
  for (const [index, one] of emoji.entries()) {
    assert.ok(one.length > 0, `${STATUSES[index]} has no emoji`);
    // markdown_text is standard markdown: an unexpanded `:shortcode:` would show up literally.
    assert.ok(!one.includes(":"), `${STATUSES[index]} uses a shortcode (${one})`);
  }
});

test("the owner's update is a status line, the whole title, then the note as a quote", () => {
  const text = ownerUpdate(report({ status: "shipped", note: "Only the web UI can delete PR revisions." }));
  assert.equal(
    text,
    ["✅ **shipped** · `r_9ce7ba7636`", report().title, "", "> Only the web UI can delete PR revisions."].join("\n"),
  );
});

test("the owner's update carries no instruction line meant for b", () => {
  const text = ownerUpdate(report({ note: "Nothing was built." }));
  assert.ok(!text.includes("If you told someone you'd let them know"), text);
  assert.ok(!text.includes("retry what failed"), text);
  // The bracket header is b's framing, not the owner's.
  assert.ok(!text.includes("[your bug report"), text);
});

test("a long title is shown in full, not clipped mid-word", () => {
  const title = "the tool i have updates the body but has no way to touch the edit history, and the only fix is in the web UI, so i should stop looking for an API";
  const text = ownerUpdate(report({ title }));
  assert.ok(text.includes(title), text);
  assert.equal(text.split("\n")[1], title);
});

test("a long note is trimmed to a word boundary with a real ellipsis", () => {
  const text = ownerUpdate(report({ note: LONG_NOTE }));
  const quote = text.slice(text.indexOf("> "));
  assert.ok(quote.startsWith("> You were right: GitHub has no API"), quote);
  assert.ok(quote.endsWith("…"), quote);
  assert.ok(quote.length < LONG_NOTE.length, "the note wasn't trimmed");
  // Cut on a space, so the last word is whole: the character before … is a letter, not a space.
  assert.match(quote, /\w…$/);
  // And nothing past the first sentence was smuggled in whole.
  assert.ok(!text.includes("history rewrite, which needs a force-push"), "the tail of a long note leaked through");
});

test("trimNote leaves a short note alone and cuts a long one on a space", () => {
  assert.equal(trimNote("  clean body only  "), "clean body only");
  assert.equal(trimNote("aaaa bbbb cccc dddd", 9), "aaaa bbbb…");
  // One enormous word has no space to break on, so it is cut where the limit lands.
  const cut = trimNote("x".repeat(600));
  assert.equal(cut.length, NOTE_LIMIT + 1);
  assert.ok(cut.endsWith("…"));
});

test("a multi-line note is quoted line by line, and a note-less report has no quote at all", () => {
  const multi = ownerUpdate(report({ note: "first line\n\nsecond line" }));
  assert.ok(multi.includes("> first line\n>\n> second line"), multi);
  const bare = ownerUpdate(report());
  assert.equal(bare, ["❓ **needs-info** · `r_9ce7ba7636`", report().title].join("\n"));
});

test("the conversation that filed the report still gets its instructions", () => {
  const text = conversationUpdate(report({ kind: "feature", status: "shipped", note: "Shipped in #47." }));
  assert.equal(
    text,
    [
      `[your feature request r_9ce7ba7636 "${report().title}" is now shipped]`,
      "What changed: Shipped in #47.",
      "If you told someone you'd let them know, tell them now. If it was a fix, retry what failed before saying it works.",
    ].join("\n"),
  );
  // The full note, however long, is b's to read.
  assert.ok(conversationUpdate(report({ note: LONG_NOTE })).includes("which needs a force-push"));
});
