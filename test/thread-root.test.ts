import assert from "node:assert/strict";
import test from "node:test";

import { ROOT_CHARS, clearThreadRootCache, clipRoot, threadRootText } from "../agent/lib/slack/thread-root.ts";

function fakeSlack(replies: Record<string, string>, calls: string[] = []) {
  return async (op: string, body: Record<string, string | number | boolean | undefined>) => {
    calls.push(`${op}:${String(body.ts)}`);
    const text = replies[String(body.ts)];
    return text === undefined ? { messages: [] } : { messages: [{ ts: String(body.ts), text }] };
  };
}

test("top-level message asks Slack nothing and gets no subject", async () => {
  clearThreadRootCache();
  const calls: string[] = [];
  const root = await threadRootText({ channelId: "D1", ts: "2.0", request: fakeSlack({}, calls) });
  assert.equal(root, null);
  assert.deepEqual(calls, []);
});

test("a message that is its own root asks Slack nothing", async () => {
  clearThreadRootCache();
  const calls: string[] = [];
  const root = await threadRootText({ channelId: "D1", ts: "2.0", threadTs: "2.0", request: fakeSlack({}, calls) });
  assert.equal(root, null);
  assert.deepEqual(calls, []);
});

test("a reply gets its thread root's text", async () => {
  clearThreadRootCache();
  const calls: string[] = [];
  const root = await threadRootText({
    channelId: "D1",
    ts: "2.0",
    threadTs: "1.0",
    request: fakeSlack({ "1.0": "PR for you: github.com/lordbagel42/b/pull/80" }, calls),
  });
  assert.equal(root, "PR for you: github.com/lordbagel42/b/pull/80");
  assert.deepEqual(calls, ["conversations.replies:1.0"]);
});

test("the second message in the same thread reuses the cached root", async () => {
  clearThreadRootCache();
  const calls: string[] = [];
  const request = fakeSlack({ "1.0": "PR for you: #80" }, calls);
  await threadRootText({ channelId: "D1", ts: "2.0", threadTs: "1.0", request });
  const again = await threadRootText({ channelId: "D1", ts: "3.0", threadTs: "1.0", request });
  assert.equal(again, "PR for you: #80");
  assert.equal(calls.length, 1);
});

test("a cached root expires after the TTL", async () => {
  clearThreadRootCache();
  const calls: string[] = [];
  const request = fakeSlack({ "1.0": "PR for you: #80" }, calls);
  const t0 = 1_000_000;
  await threadRootText({ channelId: "D1", ts: "2.0", threadTs: "1.0", request, now: t0 });
  await threadRootText({ channelId: "D1", ts: "3.0", threadTs: "1.0", request, now: t0 + 10 * 60 * 1000 + 1 });
  assert.equal(calls.length, 2);
});

test("a Slack failure is not fatal: no subject, no throw", async () => {
  clearThreadRootCache();
  const request = async () => {
    throw new Error("ratelimited");
  };
  const root = await threadRootText({ channelId: "D1", ts: "2.0", threadTs: "1.0", request });
  assert.equal(root, null);
});

test("an empty root is no subject", async () => {
  clearThreadRootCache();
  const root = await threadRootText({ channelId: "D1", ts: "2.0", threadTs: "1.0", request: fakeSlack({ "1.0": "   " }) });
  assert.equal(root, null);
});

test("a long root is clipped and flattened", async () => {
  assert.equal(clipRoot("line one\nline two"), "line one line two");
  const long = clipRoot("x".repeat(ROOT_CHARS + 50));
  assert.equal(long.length, ROOT_CHARS + 1);
  assert.ok(long.endsWith("…"));
});
