// postCardWithFallback with fake post functions: a card Slack refuses (ok:false, a thrown error,
// or a result with no id) logs the Slack error and falls back to posting the card's text instead.
import assert from "node:assert/strict";
import { test } from "node:test";

import { postCardWithFallback } from "../agent/lib/card-post.ts";

type LogEntry = { message: string; detail?: unknown };

const recorder = () => {
  const logs: LogEntry[] = [];
  return { logs, log: (message: string, detail?: unknown) => logs.push({ message, detail }) };
};

test("a refused card logs the Slack error and falls back to the text", async () => {
  const { logs, log } = recorder();
  const postedTexts: string[] = [];
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: "invalid_blocks" }),
    postText: async (text) => {
      postedTexts.push(text);
      return { ok: true, id: "1796973139.817189" };
    },
    text: "Weekend ramen, three spots",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "1796973139.817189", fallback: true });
  assert.deepEqual(postedTexts, ["Weekend ramen, three spots"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.message, /invalid_blocks/);
  assert.match(logs[0]!.message, /Slack refused the card/);
  assert.deepEqual(logs[0]!.detail, { error: "invalid_blocks", detail: { ok: false, error: "invalid_blocks" } });
});

test("both posts failing returns ok:false with the fallback error and logs both", async () => {
  const { logs, log } = recorder();
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: "invalid_blocks" }),
    postText: async () => ({ ok: false, error: "channel_not_found" }),
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: false, error: "channel_not_found" });
  assert.equal(logs.length, 2);
  assert.match(logs[0]!.message, /invalid_blocks/);
  assert.match(logs[1]!.message, /channel_not_found/);
});

test("a thrown error from postCard falls back to the text", async () => {
  const { logs, log } = recorder();
  const result = await postCardWithFallback({
    postCard: async () => {
      throw new Error("invalid_blocks: too many blocks");
    },
    postText: async () => ({ id: "42.5" }),
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "42.5", fallback: true });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.message, /invalid_blocks: too many blocks/);
  assert.equal((logs[0]!.detail as { error?: string }).error, "invalid_blocks: too many blocks");
});

test("a result with no id counts as a refusal and falls back", async () => {
  for (const refused of [{ ok: true }, {}, null, undefined] as const) {
    const { logs, log } = recorder();
    let textCalls = 0;
    const result = await postCardWithFallback({
      postCard: async () => refused,
      postText: async () => {
        textCalls += 1;
        return { id: "7.7" };
      },
      text: "hello",
      log,
    });
    assert.deepEqual(result, { ok: true, id: "7.7", fallback: true });
    assert.equal(textCalls, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!.message, /Slack refused the card/);
  }
});

test("a plain success never calls postText and never logs", async () => {
  const { logs, log } = recorder();
  let textCalls = 0;
  const result = await postCardWithFallback({
    postCard: async () => ({ id: "99.1" }),
    postText: async () => {
      textCalls += 1;
      return { id: "should-not-post" };
    },
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "99.1", fallback: false });
  assert.equal(textCalls, 0);
  assert.deepEqual(logs, []);
});

test("empty text falls back to a placeholder instead of posting nothing", async () => {
  const postedTexts: string[] = [];
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: "invalid_blocks" }),
    postText: async (text) => {
      postedTexts.push(text);
      return { id: "3.3" };
    },
    text: "",
    log: () => {},
  });
  assert.deepEqual(result, { ok: true, id: "3.3", fallback: true });
  assert.deepEqual(postedTexts, ["(a card with no text)"]);
});

test("a thrown error from postText returns ok:false with that error", async () => {
  const { logs, log } = recorder();
  const result = await postCardWithFallback({
    postCard: async () => null,
    postText: async () => {
      throw new Error("not_in_channel");
    },
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: false, error: "not_in_channel" });
  assert.equal(logs.length, 2);
  assert.match(logs[1]!.message, /not_in_channel/);
});
