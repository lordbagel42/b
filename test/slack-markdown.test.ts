// Outbound links: Slack takes markdown but shows `[text](url)` literally, so b's reply text carries
// Slack's own `<url|text>` instead. These are the shapes a reply actually writes, including the one
// from the owner's DM (2026-12-13) where a link's destination was in angle brackets.
import assert from "node:assert/strict";
import { test } from "node:test";

import { slackLinks, stableSlackText } from "../agent/lib/slack/slack-markdown.ts";

const thread = "https://ampcode.com/threads/T-01a271ec-7db3-713c-b90f-f041e7c6615a";

test("one markdown link becomes a Slack link with the same words", () => {
  assert.equal(slackLinks(`PR with a before/after: [the thread](${thread}).`), `PR with a before/after: <${thread}|the thread>.`);
  // The shape that actually failed: the destination was written in angle brackets, as GFM allows.
  assert.equal(slackLinks(`see [the thread](<${thread}>)`), `see <${thread}|the thread>`);
});

test("several links in one reply all become links", () => {
  assert.equal(
    slackLinks("[#111](https://github.com/lordbagel42/b/pull/111) and [#112](https://github.com/lordbagel42/b/pull/112) landed"),
    "<https://github.com/lordbagel42/b/pull/111|#111> and <https://github.com/lordbagel42/b/pull/112|#112> landed",
  );
});

test("a URL with its own parentheses keeps them, and a full stop after the link stays outside it", () => {
  assert.equal(
    slackLinks("read [the article](https://en.wikipedia.org/wiki/Bagel_(food)) first."),
    "read <https://en.wikipedia.org/wiki/Bagel_(food)|the article> first.",
  );
  assert.equal(slackLinks("[repo](https://github.com/lordbagel42/b)."), "<https://github.com/lordbagel42/b|repo>.");
  // A trailing period inside the destination belongs to the URL, as written.
  assert.equal(slackLinks("[x](https://example.com/a.)"), "<https://example.com/a.|x>");
});

test("an empty label becomes the bare Slack link", () => {
  assert.equal(slackLinks("[](https://example.com/x)"), "<https://example.com/x>");
  assert.equal(slackLinks("[ ](https://example.com/x)"), "<https://example.com/x>");
});

test("a link inside inline code stays exactly as typed", () => {
  const text = "write `[the thread](https://example.com)` in the body, then [real](https://example.com/real)";
  assert.equal(slackLinks(text), "write `[the thread](https://example.com)` in the body, then <https://example.com/real|real>");
});

test("a link inside a fenced block stays exactly as typed", () => {
  const text = "```md\n[the thread](https://example.com)\n[later](https://example.com/2)\n```\nafter [one](https://example.com/3)";
  assert.equal(
    slackLinks(text),
    "```md\n[the thread](https://example.com)\n[later](https://example.com/2)\n```\nafter <https://example.com/3|one>",
  );
});

test("an existing Slack link is left alone, never wrapped again", () => {
  for (const text of [
    `<https://github.com/lordbagel42/b/pull/118|#118>`,
    `<https://example.com>`,
    `<mailto:raygenrrupe@gmail.com|mail me>`,
    `<#C082HNFPPQF> and <@U08R4KDL6UF>`,
  ]) {
    const once = slackLinks(text);
    assert.equal(once, text);
    assert.equal(slackLinks(once), once, "a second pass changes nothing");
  }
});

test("converting already converted text changes nothing", () => {
  const once = slackLinks(`[a](<https://example.com/x>) and [b](https://example.com/y)`);
  assert.equal(once, "<https://example.com/x|a> and <https://example.com/y|b>");
  assert.equal(slackLinks(once), once);
});

test("text with no links comes back unchanged", () => {
  for (const text of [
    "shipped it, live since 17:53Z.",
    "an array like [1, 2, 3] is not a link",
    "[not a link] because there is no ( after it",
    "[half](without a closing paren",
    "bare https://example.com stays a bare URL",
    "**bold** and > a quote and `code` and ```fence```",
  ]) {
    assert.equal(slackLinks(text), text);
  }
});

test("a link with a title keeps the URL and drops the title", () => {
  assert.equal(slackLinks('[x](https://example.com/a "the title")'), "<https://example.com/a|x>");
});

test("what is still arriving is left unsettled until it resolves", () => {
  // A half-written link: nothing from the `[` on is sent yet, so the next piece can still join it.
  assert.equal(stableSlackText("look at [the thr"), "look at ");
  assert.equal(stableSlackText("`[the thr"), "");
  // A finished link is settled, and it is settled in Slack's own form.
  assert.equal(stableSlackText("look at [the thread](https://x.com)"), "look at <https://x.com|the thread>");
  assert.equal(stableSlackText("an array [1, 2] is not a link"), "an array [1, 2] is not a link");
});

test("a reply that arrives in pieces is only ever extended, never rewritten", () => {
  // What a streamed reply relies on: each piece's settled text is a prefix of the next piece's, so
  // the message Slack already shows can be appended to instead of renamed under the reader.
  const whole = "shipped [#118](https://github.com/lordbagel42/b/pull/118)! the `npm test` run is green.";
  let previous = "";
  for (let at = 1; at <= whole.length; at += 1) {
    const settled = stableSlackText(whole.slice(0, at));
    assert.ok(settled.startsWith(previous), `${JSON.stringify(settled)} does not extend ${JSON.stringify(previous)}`);
    assert.ok(slackLinks(whole).startsWith(settled), "settled text is not a prefix of the finished reply");
    previous = settled;
  }
  assert.equal(previous, slackLinks(whole));
});
