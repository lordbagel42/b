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
