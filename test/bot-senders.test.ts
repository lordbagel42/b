// Runs the bot-sender path through the Slack channel's `accept` (agent/channels/slack.ts) and the
// helpers it calls (agent/lib/slack/bot-thread.ts), against stubbed Slack and Postgres: another Slack app
// gets a turn only when it names b, b never answers itself, a run of bot messages stops the exchange,
// and a bot is never the owner. No network, no Slack, no model.
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import type { SlackInboundMessageContext, SlackMessage } from "eve/channels/slack";

process.env.B_OWNER_SLACK_ID = "U1";
process.env.B_SLACK_BOT_USER_ID = "UBOT";
process.env.B_SLACK_BOT_ID = "B_BOT";
process.env.HACKCLUB_AI_API_KEY = "offline";
process.env.B_REPLY_GATE = "0";
const { accept } = await import("../agent/channels/slack.ts");
const { BOT_REPLY_CAP, postedBySelf, slackSender, trailingBotMessages } = await import("../agent/lib/slack/bot-thread.ts");

const HAMMERTIME = "UB2";
const HAMMERTIME_BOT = "B_HAM";

type Options = {
  text?: string;
  mention?: boolean;
  kind?: "reply" | "mention" | "dm";
  author?: { userId: string; isBot?: boolean } | undefined;
  raw?: Record<string, unknown>;
  thread?: { user?: string; bot_id?: string; text?: string }[];
  repliesThrow?: boolean;
  threadTs?: string;
};

// One turn through accept(): a stubbed workspace whose conversations.replies answers with `thread`,
// a stubbed db that has no thread controls, and the posts it makes noted so a test can read them.
async function send(options: Options = {}) {
  const threadTs = options.threadTs ?? "1";
  const thread = options.thread ?? [{ user: "U1", text: "root" }];
  const posts: string[] = [];
  const ended: string[] = [];
  const requests: { op: string; body: unknown }[] = [];
  const ctx = {
    edit: undefined,
    isSubscribed: async () => false,
    isBotMentioned: () => options.mention === true,
    end: async (input: { reason?: string }) => {
      ended.push(input.reason ?? "");
      return { result: async () => undefined };
    },
    thread: { post: async (text: string) => posts.push(text) },
    slack: {
      request: async (op: string, body: unknown) => {
        requests.push({ op, body });
        if (op === "conversations.replies" && options.repliesThrow) throw new Error("conversations.replies down");
        if (op === "conversations.replies") return { messages: thread };
        if (op === "users.info") return { user: { name: "raygen", profile: { display_name: "raygen" } } };
        return {};
      },
    },
  } as unknown as SlackInboundMessageContext;
  const message = {
    text: options.text ?? "hello b",
    markdown: options.text ?? "hello b",
    ts: "2.0",
    threadTs,
    channelId: "C1",
    teamId: undefined,
    author: options.author,
    attachments: [],
    raw: options.raw ?? { ts: "2.0", thread_ts: threadTs },
  } as SlackMessage;
  const turn = await accept(ctx, message, options.kind ?? "reply");
  return { turn, posts, ended, requests };
}

// A message another app posted: Slack sends bot_id, and a message with no user at all is the classic
// `bot_message` shape (eve leaves `author` undefined for it).
const fromBot = (options: Omit<Options, "author" | "raw"> & { userId?: string; botId?: string; appId?: string } = {}) => {
  const { userId = HAMMERTIME, botId = HAMMERTIME_BOT, appId, ...rest } = options;
  return send({
    ...rest,
    author: userId === "" ? undefined : { userId, isBot: true },
    raw: {
      ts: "2.0",
      thread_ts: rest.threadTs ?? "1",
      bot_id: botId,
      username: "hammertime",
      ...(appId !== undefined && { app_id: appId }),
    },
  });
};

test("an unmentioned bot message is ignored, even in a thread b follows", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const ignored = await fromBot({ text: "just chatting" });
  assert.equal(ignored.turn, null);
  // No lookup for a thread that never gets a turn, and nothing posted.
  assert.deepEqual(
    ignored.requests.filter((r) => r.op === "conversations.replies"),
    [],
  );
  assert.deepEqual(ignored.posts, []);
});

test("a bot that mentions b gets a turn, tagged as a bot and authorised as a guest", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const { turn } = await fromBot({ text: `<@UBOT> can you see this?`, mention: true });
  assert.ok(turn);
  assert.match(turn.guidance, /^\[sender: UB2 · hammertime · bot\]$/m);
  assert.match(turn.guidance, /another Slack app \(hammertime\), not a person/);
  assert.equal(turn.auth.attributes.role, "guest");
  assert.equal(turn.auth.principalId, HAMMERTIME);
});

test("a classic bot_message with a bot_id and no user is keyed on the bot id and still answered", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const botOnly = await send({
    text: `<@UBOT> hi`,
    mention: true,
    author: undefined,
    raw: { ts: "2.0", thread_ts: "1", bot_id: "B_OTHERAPP", username: "deploybot" },
  });
  assert.ok(botOnly.turn);
  assert.match(botOnly.turn.guidance, /^\[sender: bot:B_OTHERAPP · deploybot · bot\]$/m);
  assert.equal(botOnly.turn.auth.attributes.role, "guest");
  assert.equal(botOnly.turn.auth.principalId, "bot:B_OTHERAPP");
});

test("b never answers itself: its own user id, bot id, or app id all read as self", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const self = (raw: Record<string, unknown>) =>
    send({ text: "<@UBOT> me again", mention: true, author: { userId: "UBOT", isBot: true }, raw: { ts: "2.0", thread_ts: "1", ...raw } });
  assert.equal((await self({ bot_id: "B_BOT" })).turn, null);
  // Same user id, another app: not b, so it is a sender like any other.
  assert.ok((await self({ bot_id: "B_OTHER" })).turn);
  assert.equal((await self({ app_id: undefined, bot_id: "B_BOT" })).turn, null);
  // A message with no bot id at all falls back to the user id.
  assert.equal((await self({})).turn, null);
});

test("a run of bot messages in the thread stops the exchange", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const runOf = (length: number) =>
    Array.from({ length }, (_, index) => ({
      user: index % 2 === 0 ? HAMMERTIME : "UBOT",
      bot_id: index % 2 === 0 ? HAMMERTIME_BOT : "B_BOT",
      text: "ping",
    }));
  const capped = await fromBot({ mention: true, thread: [{ user: "U1", text: "root" }, ...runOf(BOT_REPLY_CAP)] });
  assert.equal(capped.turn, null);
  const allowed = await fromBot({ mention: true, thread: [{ user: "U1", text: "root" }, ...runOf(BOT_REPLY_CAP - 1)] });
  assert.ok(allowed.turn);
  // A person speaking in between starts a fresh run.
  const afterHuman = await fromBot({
    mention: true,
    thread: [{ user: "U1", text: "root" }, ...runOf(BOT_REPLY_CAP), { user: "U1", text: "thanks" }],
  });
  assert.ok(afterHuman.turn);
});

test("an unreadable thread fails closed for a bot, and a top-level message starts at zero", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const unreadable = await fromBot({ mention: true, repliesThrow: true });
  assert.equal(unreadable.turn, null);
  const topLevel = await fromBot({ mention: true, threadTs: "2.0" });
  assert.ok(topLevel.turn);
});

test("a bot is never the owner, so a bot cannot leave or reset a thread", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  for (const text of ["leave", "/reset"]) {
    const { turn, posts, ended } = await send({
      text,
      mention: true,
      author: { userId: "U1", isBot: true },
      raw: { ts: "2.0", thread_ts: "1", bot_id: "B_OTHER" },
    });
    assert.ok(turn, text);
    assert.equal(turn.auth.attributes.role, "guest", text);
    assert.deepEqual(ended, [], text);
    assert.deepEqual(posts, [], text);
  }
});

test("people are untouched: a plain reply in a followed thread still gets a turn", async () => {
  pg.Pool.prototype.query = (async () => ({ rows: [] })) as unknown as typeof pg.Pool.prototype.query;
  const { turn } = await send({
    text: "what's up",
    author: { userId: "U2" },
    thread: [
      { user: "U1", text: "root" },
      { user: "UBOT", bot_id: "B_BOT", text: "a reply b already posted" },
    ],
  });
  assert.ok(turn);
  assert.match(turn.guidance, /\[sender: U2 · raygen · guest\]/);
  assert.doesNotMatch(turn.guidance, /another Slack app/);
  assert.equal(turn.auth.principalId, "U2");
});

test("the helpers read a raw event the way Slack sends bots' messages", async () => {
  const base = (raw: Record<string, unknown>, author?: SlackMessage["author"]) =>
    ({ text: "", markdown: "", ts: "2.0", threadTs: "1", channelId: "C1", teamId: undefined, author, attachments: [], raw }) as SlackMessage;
  assert.deepEqual(slackSender(base({ bot_id: "B1" })), { botId: "B1", key: "bot:B1", isBot: true });
  assert.deepEqual(slackSender(base({ bot_id: "B1", user: "U2" }, { userId: "U2", isBot: true, userName: undefined, fullName: undefined })), {
    userId: "U2",
    botId: "B1",
    key: "U2",
    isBot: true,
  });
  assert.equal(slackSender(base({})), undefined);

  const request = async (op: string, body: unknown) => {
    assert.equal(op, "conversations.replies");
    assert.equal((body as { inclusive?: boolean }).inclusive, false);
    return { messages: [{ user: "U1", text: "root" }, { bot_id: "B1", text: "ping" }, { bot_id: "B2", text: "pong" }] };
  };
  assert.equal(await trailingBotMessages(request as never, base({}), "UBOT"), 2);
  assert.equal(await postedBySelf(request as never, { userId: "UBOT", key: "UBOT", isBot: true }), true);
  assert.equal(await postedBySelf(request as never, { botId: "B_BOT", key: "bot:B_BOT", isBot: true }), true);
  assert.equal(await postedBySelf(request as never, { botId: "B_OTHER", key: "bot:B_OTHER", isBot: true }), false);
  assert.equal(await postedBySelf(request as never, { appId: "A_SELF", key: "bot:B_X", isBot: true }), false);
});
