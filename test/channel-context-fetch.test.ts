// The Slack calls behind the channel context: which messages become the block, and what happens
// when Slack refuses, stalls, or has already answered a moment ago. A stub stands in for
// ctx.slack.request, so nothing here talks to Slack.
import assert from "node:assert/strict";
import { test } from "node:test";

const { recentChannelContext } = await import("../agent/lib/slack-channel-context.ts");

type Body = Record<string, unknown>;
const stamp = Date.now();
const ok = (payload: Body) => ({ ok: true, ...payload });

// A fake Slack: records each method and answers whatever the handler returns.
function slackApi(handler: (operation: string, body: Body) => unknown) {
  const calls: string[] = [];
  return {
    calls,
    request: async (operation: string, body: unknown) => {
      calls.push(operation);
      return handler(operation, body as Body) ?? { ok: true };
    },
  };
}

test("builds the block from history, replies, and names", async () => {
  const api = slackApi((operation, body) => {
    if (operation === "conversations.info") return ok({ channel: { name: "general" } });
    if (operation === "conversations.history")
      return ok({
        messages: [
          { ts: "300.000001", user: "U1", text: "<@UB> what's the deploy status?", thread_ts: "300.000001", reply_count: 0 },
          { ts: "200.000001", user: "U2", text: "the cache is cold again", thread_ts: "200.000001", reply_count: 2 },
          { ts: "150.000001", user: "U1", text: "restarted it", thread_ts: "150.000001", reply_count: 0 },
        ],
      });
    if (operation === "conversations.replies" && body.ts === "200.000001")
      return ok({
        messages: [
          { ts: "200.000001", user: "U2", text: "the cache is cold again" },
          { ts: "200.000002", user: "UB", text: "try the warmer" },
          { ts: "200.000003", user: "U1", text: "that fixed it" },
        ],
      });
    if (operation === "users.info") return ok({ user: { name: body.user === "U1" ? "alice" : "bob" } });
    return null;
  });

  const block = await recentChannelContext({
    request: api.request,
    channelId: `C-context-${stamp}`,
    triggerTs: "300.000001",
    threadTs: "300.000001",
    selfId: "UB",
  });

  assert.ok(block);
  assert.match(block, /^Recent conversation in #general — other people talking, background only/);
  assert.ok(!block.includes("what's the deploy status?"));
  assert.match(block, /thread 200\.000001 — bob, b, alice/);
  assert.match(block, / {2}b: try the warmer/);
  assert.match(block, / {2}alice: that fixed it/);
  assert.match(block, / {2}alice: restarted it/);
  assert.ok(api.calls.includes("conversations.replies"));
});

test("gives no context when Slack refuses the history read", async () => {
  const api = slackApi((operation) =>
    operation === "conversations.history" ? { ok: false, error: "missing_scope" } : null,
  );
  const block = await recentChannelContext({
    request: api.request,
    channelId: `C-refused-${stamp}`,
    triggerTs: "100.000001",
    selfId: "UB",
  });
  assert.equal(block, null);
});

test("stops waiting on a stalled Slack inside its budget", async () => {
  const api = slackApi(() => new Promise(() => undefined));
  const started = Date.now();
  const block = await recentChannelContext({
    request: api.request,
    channelId: `C-stall-${stamp}`,
    triggerTs: "100.000001",
    budgetMs: 150,
    selfId: "UB",
  });
  assert.equal(block, null);
  assert.ok(Date.now() - started < 2000, `waited ${Date.now() - started}ms`);
});

test("reuses a channel's snapshot, and still respects the newer trigger", async () => {
  const api = slackApi((operation) =>
    operation === "conversations.history"
      ? ok({
          messages: [
            { ts: "100.000001", user: "U1", text: "first ping", thread_ts: "100.000001" },
            { ts: "200.000001", user: "U1", text: "second ping", thread_ts: "200.000001" },
          ],
        })
      : null,
  );
  const channelId = `C-cache-${stamp}`;
  const first = await recentChannelContext({ request: api.request, channelId, triggerTs: "100.000001", selfId: "UB" });
  const calls = api.calls.length;
  const second = await recentChannelContext({ request: api.request, channelId, triggerTs: "200.000001", selfId: "UB" });
  assert.equal(api.calls.length, calls);
  assert.match(first!, /second ping/);
  assert.ok(!first!.includes("first ping"));
  assert.match(second!, /first ping/);
  assert.ok(!second!.includes("second ping"));
});
