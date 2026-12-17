// Mentions in reply text: Slack renders <@U0ABC123> and shows anything else as the literal text it
// is, so a name-shaped mention has to become an id (or lose its brackets) before it is sent.
import assert from "node:assert/strict";
import { test } from "node:test";

import { personId, rememberPersonName, resolveMentions } from "../agent/lib/slack/slack-mentions.ts";

const hna = "U081C6XT885";
const names: Record<string, string> = { hna, hanabanana: hna, sahana: hna, b: "U0CQQVCHMPG" };
const lookup = (name: string) => names[name.toLowerCase()];

test("a name b knows becomes the mention Slack renders", () => {
  assert.equal(resolveMentions("<hna> that id is me", lookup), `<@${hna}> that id is me`);
  assert.equal(resolveMentions("<@hna> hi", lookup), `<@${hna}> hi`);
  assert.equal(resolveMentions("<Sahana> hi", lookup), `<@${hna}> hi`);
});

test("a name b does not know loses the brackets instead of looking broken", () => {
  assert.equal(resolveMentions("<someone> hi", lookup), "@someone hi");
  assert.equal(resolveMentions("<@someone> hi", lookup), "@someone hi");
});

test("mentions and controls already written correctly are left exactly as they are", () => {
  for (const text of [
    `<@${hna}> hi`,
    "<@W0ABC123> hi",
    "<!here> hi",
    "<!channel>",
    "<#C082HNFPPQF>",
    `<@${hna}|hna> hi`,
    "<https://github.com/lordbagel42/b/pull/111|#111>",
    "<mailto:raygenrrupe@gmail.com|mail>",
  ]) {
    assert.equal(resolveMentions(text, lookup), text);
  }
});

test("code is never rewritten", () => {
  assert.equal(resolveMentions("```ts\nconst x = <div>;\n```", lookup), "```ts\nconst x = <div>;\n```");
  assert.equal(resolveMentions("use `Array<T>` here", lookup), "use `Array<T>` here");
  assert.equal(resolveMentions("`<hna>` then <hna>", lookup), "`<hna>` then " + `<@${hna}>`);
});

test("prose without an angle bracket is returned untouched", () => {
  assert.equal(resolveMentions("no brackets here, 3 steps", lookup), "no brackets here, 3 steps");
});

test("the name b's own notes give a person resolves, once a card is read", () => {
  rememberPersonName("hna", hna);
  assert.equal(personId("Hna"), hna);
  assert.equal(personId("nobody"), undefined);
  const fromNotes = (name: string) => personId(name) ?? lookup(name);
  assert.equal(resolveMentions("<hna> that id is me", fromNotes), `<@${hna}> that id is me`);
  assert.equal(resolveMentions("<@hna> you?", fromNotes), `<@${hna}> you?`);
});

test("a second pass changes nothing", () => {
  const once = resolveMentions("<hna> and <someone>", lookup);
  assert.equal(resolveMentions(once, lookup), once);
});
