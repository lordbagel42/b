// postCardWithFallback with fake post functions: a card Slack refuses (ok:false, a thrown error,
// or a result with no id) logs the Slack error and falls back to posting the card's text instead.
import assert from "node:assert/strict";
import { test } from "node:test";

import { postCardWithFallback } from "../agent/lib/cards/card-post.ts";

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

test("an image refusal is retried without the pictures before falling back to text", async () => {
  const { logs, log } = recorder();
  const refusal = 'Slack rejected blocks (invalid_blocks): ["downloading image failed [json-pointer:/blocks/2/image_url]"]';
  let textCalls = 0;
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: refusal }),
    postCardWithoutImages: async () => ({ id: "1796973139.900001" }),
    postText: async () => {
      textCalls += 1;
      return { id: "should-not-post" };
    },
    text: "Hack Club",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "1796973139.900001", fallback: false, imagesDropped: true });
  assert.equal(textCalls, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.message, /posted it again without its pictures/);
});

test("a refusal that names no image goes straight to the text fallback", async () => {
  const { logs, log } = recorder();
  let strippedCalls = 0;
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: "invalid_blocks: uneven_table_rows_not_allowed" }),
    postCardWithoutImages: async () => {
      strippedCalls += 1;
      return { id: "unexpected" };
    },
    postText: async () => ({ id: "5.5" }),
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "5.5", fallback: true });
  assert.equal(strippedCalls, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.message, /posting its text instead/);
});

test("a stripped retry Slack refuses too still falls back to the text", async () => {
  const { logs, log } = recorder();
  const result = await postCardWithFallback({
    postCard: async () => ({ ok: false, error: "downloading image failed" }),
    postCardWithoutImages: async () => ({ ok: false, error: "invalid_blocks" }),
    postText: async () => ({ id: "6.6" }),
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "6.6", fallback: true });
  assert.equal(logs.length, 2);
  assert.match(logs[0]!.message, /without its pictures was refused too/);
  assert.match(logs[1]!.message, /invalid_blocks/);
});

test("a stripped retry that throws still falls back to the text", async () => {
  const { logs, log } = recorder();
  const result = await postCardWithFallback({
    postCard: async () => ({ error: "downloading image failed [json-pointer:/blocks/2/image_url]" }),
    postCardWithoutImages: async () => {
      throw new Error("rate_limited");
    },
    postText: async () => ({ id: "8.8" }),
    text: "hello",
    log,
  });
  assert.deepEqual(result, { ok: true, id: "8.8", fallback: true });
  assert.equal(logs.length, 2);
  assert.match(logs[1]!.message, /rate_limited/);
});

