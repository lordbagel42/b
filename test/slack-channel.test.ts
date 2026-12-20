import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { SlackInboundMessageContext, SlackMessage } from "eve/channels/slack";

process.env.B_OWNER_SLACK_ID = "U1";
process.env.B_SLACK_BOT_USER_ID = "UBOT";
process.env.HACKCLUB_AI_API_KEY = "offline";
const { accept } = await import("../agent/channels/slack.ts");

test("leave survives the bot's own departure post and only a fresh mention resumes replies", async (t) => {
  const controls = new Map<string, { since: string; muted: boolean }>();
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, [key, since, muted] = []) => {
    if (!sql.includes("b_slack_thread_control")) return { rows: [] };
    if (sql.startsWith("insert")) controls.set(key, { since, muted });
    if (sql.startsWith("update")) controls.set(key, { since, muted: false });
    return { rows: [controls.get(key)] };
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ answers: { addressee: { probabilities: { b: 0 } } } }));
  const posts: string[] = [];
  let subscribed = true;
  let ts = 10;
  const send = (text: string, kind: "reply" | "mention" | "dm" = "reply", threadTs = "1", edit = false) => {
    const ctx = {
      edit,
      isSubscribed: async () => subscribed,
      isBotMentioned: () => false,
      end: async () => ({
        result: async () => {
          subscribed = false;
        },
      }),
      thread: { post: async (text: string) => posts.push(text) },
      slack: { request: async () => ({ messages: posts.map((text) => ({ user: "UBOT", text })) }) },
    } as unknown as SlackInboundMessageContext;
    return accept(ctx, { channelId: "C1", author: { userId: "U1" }, text, ts: String(++ts), threadTs } as SlackMessage, kind);
  };

  process.env.B_REPLY_GATE = "1";
  assert.equal(await send("side chat"), null);
  assert.match((await send("question", "mention"))!.context![0], /side chat/);
  assert.equal((await send("again", "mention"))!.context, undefined);
  assert.equal(await send("old context"), null);
  assert.equal(await send("leave"), null);
  assert.equal(subscribed, false);
  assert.match(posts[0], /stay quiet/);
  process.env.B_REPLY_GATE = "0";
  assert.equal(await send("ambient"), null);
  assert.equal(await send("edit", "mention", "1", true), null);
  assert.equal(await send("plain DM", "dm"), null);
  assert.ok(await send("different thread", "mention", "2"));
  subscribed = true;
  assert.equal(await send("subscribed"), null);
  assert.equal((await send("come back", "mention"))!.context, undefined);
  assert.ok(await send("ambient again"));

  process.env.B_REPLY_GATE = "1";
  assert.equal(await send("before reset"), null);
  assert.equal(await send("/reset"), null);
  assert.match(posts[1], /fresh session.*saved memories/);
  assert.equal((await send("new question", "mention"))!.context, undefined);
});

test("a mass ping gets one static refusal and the refusal doesn't invite ambient turns", async (t) => {
  const muted = new Set<string>();
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, [key] = []) => {
    if (sql.startsWith("insert into b_slack_thread_control")) {
      const fresh = !muted.has(key);
      muted.add(key);
      return { rowCount: Number(fresh) };
    }
    return { rows: muted.has(key) ? [{ muted: true, since: "1" }] : [] };
  });
  const posts: string[] = [];
  const send = (text: string, kind: "mention" | "reply" | "dm", ts = "1", edit = false) => {
    const ctx = {
      edit,
      isSubscribed: async () => true,
      isBotMentioned: () => false,
      thread: { post: async (text: string) => posts.push(text) },
      slack: { request: async () => ({ messages: [] }) },
    } as unknown as SlackInboundMessageContext;
    return accept(ctx, { channelId: "C2", author: { userId: "U2" }, text, ts, threadTs: "1" } as SlackMessage, kind);
  };
  const group = "<@UBOT> " + Array.from({ length: 8 }, (_, i) => `<@U000000${i}>`).join(" ");
  assert.ok(await send(`${group} <@UBOT|b>`, "mention"));
  const mass = `${group} <@W1234567|another>`;
  assert.ok(await send(mass, "dm"));
  assert.equal(await send(mass, "mention"), null);
  assert.equal(await send(mass, "mention"), null);
  assert.equal(await send(mass, "mention", "1", true), null);
  assert.equal(await send("any updates?", "reply", "2"), null);
  assert.equal(await send(mass, "reply", "3"), null);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /10 accounts.*wasting tokens/);
});

test("guests over the daily spend cap get a refusal; the owner is exempt and can see today's spend", async (t) => {
  process.env.B_SLACK_DAILY_CAP_USD = "0.5";
  const spent: Record<string, number> = { U1: 9, U2: 0.6, U3: 0.1 };
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, params: string[] = []) => {
    if (sql.startsWith("select usd from b_slack_spend")) return { rows: [{ usd: spent[params[1]] ?? 0 }] };
    if (sql.startsWith("select user_id")) return { rows: Object.entries(spent).map(([user_id, usd]) => ({ user_id, usd, turns: 2 })) };
    return { rows: [] };
  });
  const posts: string[] = [];
  const send = (userId: string, text: string) => {
    const ctx = {
      edit: false,
      isSubscribed: async () => false,
      isBotMentioned: () => false,
      thread: { post: async (text: string) => posts.push(text) },
      slack: { request: async () => ({ messages: [] }) },
    } as unknown as SlackInboundMessageContext;
    return accept(ctx, { channelId: "D1", author: { userId }, text, ts: "5" } as SlackMessage, "dm");
  };
  assert.equal(await send("U2", "hi"), null);
  assert.match(posts.pop()!, /today's limit/);
  assert.ok(await send("U3", "hi"));
  assert.ok(await send("U1", "hi"));
  assert.ok(await send("U2_never_seen", "hi"));
  assert.equal(posts.length, 0);
  assert.equal(await send("U1", "spend"), null);
  const report = posts.pop()!;
  assert.match(report, /cap \$0\.50/);
  assert.match(report, /<@U2>: \$0\.6000 .*\(capped\)/);
  assert.match(report, /<@U1>: .*\(owner, no cap\)/);
  assert.doesNotMatch(report, /<@U3>.*capped/);
  delete process.env.B_SLACK_DAILY_CAP_USD;
});
