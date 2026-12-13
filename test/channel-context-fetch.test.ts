// The Slack calls behind the channel background, and its wiring into accept(): who gets it, how many
// calls it costs, what a slow Slack does, and that it rides along with the context already there. A
// stub stands in for ctx.slack.request, so nothing here talks to Slack.
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { SlackInboundMessageContext, SlackMessage } from "eve/channels/slack";

process.env.B_OWNER_SLACK_ID = "U1";
process.env.B_SLACK_BOT_USER_ID = "UB";
process.env.HACKCLUB_AI_API_KEY = "test";
const { recentChannelContext } = await import("../agent/lib/slack-channel-context.ts");
const { accept } = await import("../agent/channels/slack.ts");

type Body = Record<string, unknown>;
const ok = (payload: Body) => ({ ok: true, ...payload });

// A fake Slack channel with three threads, one of them long. Records every method it is asked for.
function slackApi(channel: { is_private?: boolean } = {}) {
  const calls: string[] = [];
  const request = async (operation: string, raw: unknown) => {
    const body = raw as Body;
    calls.push(operation);
    if (operation === "conversations.info") return ok({ channel: { name: "general", ...channel } });
    if (operation === "conversations.history")
      return ok({
        messages: [
          { ts: "400.000001", user: "U2", text: "<@UB> what's the deploy status?" },
          { ts: "300.000001", user: "U1", text: "shipping at 5", reply_count: 0 },
          { ts: "200.000001", user: "U2", text: "the cache is cold again", reply_count: 12, latest_reply: "250.000001" },
          { ts: "150.000001", user: "U3", text: "lunch?", reply_count: 1, latest_reply: "160.000001" },
          { ts: "100.000001", user: "U3", text: "old news", reply_count: 2, latest_reply: "110.000001" },
        ],
      });
    if (operation === "conversations.replies" && body.ts === "200.000001")
      return ok({
        messages: [
          { ts: "200.000001", user: "U2", text: "the cache is cold again" },
          ...Array.from({ length: 11 }, (_unused, index) => ({ ts: `2${10 + index}.000001`, user: "U3", text: `reply ${index}` })),
          { ts: "250.000001", user: "UB", text: "try the warmer" },
        ],
      });
    if (operation === "conversations.replies")
      return ok({
        messages: [
          { ts: body.ts, text: "root" },
          { ts: "160.000001", user: "U2", text: "sure" },
        ],
      });
    return ok({ messages: [] });
  };
  return { calls, request };
}

const names: Record<string, string> = { U1: "raygen", U2: "alice", U3: "bob" };
const nameOf = async (id: string) => names[id] ?? id;
let channels = 0;
const input = (api: ReturnType<typeof slackApi>, extra: Partial<Parameters<typeof recentChannelContext>[0]> = {}) => ({
  request: api.request,
  channelId: `C${++channels}`,
  triggerTs: "400.000001",
  fromOwner: true,
  ownerId: "U1",
  nameOf,
  ...extra,
});

test("builds the block from history and a bounded number of reply fetches", async () => {
  const api = slackApi();
  const block = (await recentChannelContext(input(api)))!;
  assert.match(block, /^\[Background: recent messages from other threads in #general/);
  assert.ok(!block.includes("what's the deploy status?"));
  assert.match(block, /\[thread 200\.000001 \(12 replies, last 5 shown\)\]/);
  assert.match(block, / {2}b \(you\): try the warmer/);
  assert.match(block, / {2}raygen \(b's owner\): shipping at 5/);
  assert.match(block, / {2}alice: sure/);
  assert.ok(!block.includes("reply 5"));
  // Four threads shown, three with replies, but only the two newest of those cost a replies call.
  assert.equal(api.calls.filter((call) => call === "conversations.replies").length, 2);
  assert.ok(block.includes("old news") && !block.includes("110.000001"));
});

test("gives a guest the background only in a public channel, and skips history for a private one", async () => {
  const open = slackApi();
  assert.ok(await recentChannelContext(input(open, { fromOwner: false })));
  const closed = slackApi({ is_private: true });
  assert.equal(await recentChannelContext(input(closed, { fromOwner: false })), null);
  assert.deepEqual(closed.calls, ["conversations.info"]);
  assert.ok(await recentChannelContext(input(slackApi({ is_private: true }))));
});

test("skips the mention's own thread and doesn't repeat an unchanged block in that thread", async () => {
  const api = slackApi();
  const channelId = "C-repeat";
  const first = (await recentChannelContext(input(api, { channelId, triggerTs: "220.000001", threadTs: "200.000001" })))!;
  assert.ok(!first.includes("cache is cold"));
  assert.match(first, /shipping at 5/);
  assert.equal(await recentChannelContext(input(api, { channelId, triggerTs: "230.000001", threadTs: "200.000001" })), null);
  assert.ok(await recentChannelContext(input(api, { channelId, triggerTs: "240.000001", threadTs: "300.000001" })));
});

test("stops waiting on a stalled Slack inside its budget, and survives a throwing one", async () => {
  const started = Date.now();
  const stalled = { calls: [], request: () => new Promise(() => undefined) } as unknown as ReturnType<typeof slackApi>;
  assert.equal(await recentChannelContext(input(stalled, { budgetMs: 100 })), null);
  assert.ok(Date.now() - started < 1000, `waited ${Date.now() - started}ms`);
  const throwing = {
    calls: [],
    request: () => {
      throw new Error("boom");
    },
  } as unknown as ReturnType<typeof slackApi>;
  assert.equal(await recentChannelContext(input(throwing)), null);
});

test("accept() appends the background to held-back lines on a person's mention, and not for a bot or a DM", async (t) => {
  t.mock.method(pg.Pool.prototype, "query", async () => ({ rows: [] }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ answers: { addressee: { probabilities: { b: 0 } } } }));
  const api = slackApi();
  let ts = 500;
  const send = async (text: string, kind: "reply" | "mention" | "dm", author: Body, channelId = "C-accept") => {
    const ctx = {
      edit: false,
      isSubscribed: async () => true,
      isBotMentioned: () => false,
      thread: { post: async () => undefined },
      slack: { request: api.request },
    } as unknown as SlackInboundMessageContext;
    return accept(ctx, { channelId, author, text, ts: `${++ts}.000001`, threadTs: "450.000001" } as unknown as SlackMessage, kind);
  };

  process.env.B_REPLY_GATE = "1";
  try {
    assert.equal(await send("side chat", "reply", { userId: "U2" }), null);
    const turn = (await send("<@UB> what's up?", "mention", { userId: "U2" }))!;
    assert.equal(turn.context!.length, 2);
    assert.match(turn.context![0]!, /side chat/);
    assert.match(turn.context![1]!, /^\[Background: recent messages/);

    const before = api.calls.length;
    const fromBot = await send("<@UB> ping", "mention", { userId: "U9", isBot: true, botId: "B9" }, "C-accept-bot");
    assert.equal(fromBot?.context?.some((line) => line.startsWith("[Background")) ?? false, false);
    assert.ok(!api.calls.slice(before).includes("conversations.history"));
    const dm = await send("hi", "dm", { userId: "U1" }, "D1");
    assert.equal(dm?.context, undefined);
  } finally {
    process.env.B_REPLY_GATE = "0";
  }
});
