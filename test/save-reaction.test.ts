// Tests the owner-only :b-save: reaction that sends a Slack message or thread to b as a turn in the
// owner's DM. The Slack Web API and eve's ctx.send are stubbed.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const OWNER = "U_OWNER";
process.env.B_OWNER_SLACK_ID = OWNER;

const { handleSaveReaction, handleSaveShortcut, saveReactionTarget } = await import("../agent/lib/slack/save-reaction.ts");

let responses: Record<string, (body: Record<string, unknown>) => unknown> = {};
let sent: { message: string; options: Record<string, any> }[] = [];
const slack = { request: async (op: string, body: unknown) => responses[op]?.(body as Record<string, unknown>) ?? { ok: false } };
const send = async (message: string, options: unknown) => {
  sent.push({ message, options: options as Record<string, any> });
};

const reaction = (over: Record<string, unknown> = {}, ts = "100.1") => ({
  type: "reaction_added",
  user: OWNER,
  reaction: "b-save",
  item: { type: "message", channel: "C123", ts },
  ...over,
});

const users: Record<string, string> = { U_SAM: "sam", U_ANA: "ana" };

beforeEach(() => {
  sent = [];
  responses = {
    "users.info": (b) => ({ ok: true, user: { profile: { display_name: users[b.user as string] } } }),
    "chat.getPermalink": () => ({ ok: true, permalink: "https://hc.slack.com/archives/C123/p1001" }),
    "conversations.open": () => ({ ok: true, channel: { id: "D_OWNER" } }),
  };
});

test("only the owner's :b-save: on a message counts", () => {
  assert.deepEqual(saveReactionTarget(reaction()), { channelId: "C123", ts: "100.1" });
  assert.equal(saveReactionTarget(reaction({ user: "U_SAM" })), null);
  assert.equal(saveReactionTarget(reaction({ reaction: "bug" })), null);
  assert.equal(saveReactionTarget(reaction({ type: "reaction_removed" })), null);
});

test("a guest's reaction sends nothing and calls no Slack API", async () => {
  responses = {};
  assert.deepEqual(await handleSaveReaction({ event: reaction({ user: "U_SAM" }), slack, send }), { status: "ignored" });
  assert.equal(sent.length, 0);
});

test("reacting on a thread root sends the whole thread to the owner's DM", async () => {
  const thread = [
    { ts: "100.1", user: "U_SAM", text: "can we move the demo?", reply_count: 2, thread_ts: "100.1" },
    { ts: "100.2", user: "U_ANA", text: "thursday works", thread_ts: "100.1" },
    { ts: "100.3", user: "U_SAM", text: "thursday it is", thread_ts: "100.1" },
  ];
  responses["conversations.history"] = () => ({ ok: true, messages: [thread[0]] });
  responses["conversations.replies"] = () => ({ ok: true, messages: thread });

  await handleSaveReaction({ event: reaction(), slack, send });

  assert.equal(sent.length, 1);
  const { message, options } = sent[0]!;
  assert.deepEqual(options.target, { channelId: "D_OWNER" });
  assert.equal(options.auth.attributes.role, "owner");
  assert.equal(options.idempotencyKey, "save-reaction:C123:100.1");
  assert.match(message, /Slack thread from <#C123>/);
  // In order, each with its author's name.
  assert.ok(message.indexOf("sam: can we move the demo?") < message.indexOf("ana: thursday works"));
  assert.ok(message.indexOf("ana: thursday works") < message.indexOf("sam: thursday it is"));
  assert.match(message, /Link: https:\/\/hc\.slack\.com\/archives\/C123\/p1001/);
});

test("reacting on a reply sends only that reply, with the root as context", async () => {
  responses["conversations.history"] = () => ({ ok: true, messages: [] });
  responses["conversations.replies"] = (b) =>
    b.latest
      ? { ok: true, messages: [{ ts: "100.2", user: "U_ANA", text: "thursday works", thread_ts: "100.1" }] }
      : { ok: true, messages: [{ ts: "100.1", user: "U_SAM", text: "can we move the demo?", reply_count: 2, thread_ts: "100.1" }] };

  await handleSaveReaction({ event: reaction({}, "100.2"), slack, send });

  const { message, options } = sent[0]!;
  assert.match(message, /Slack message from <#C123>/);
  assert.match(message, /ana: thursday works/);
  assert.match(message, /thread whose root is: "can we move the demo\?"/);
  assert.doesNotMatch(message, /sam: can we move the demo/);
  assert.equal(options.idempotencyKey, "save-reaction:C123:100.2");
});

const shortcut = (over: Record<string, unknown> = {}) => ({
  type: "message_action",
  callbackId: "b_save",
  user: { id: OWNER },
  channelId: "C999",
  message: { ts: "200.1", text: "lunch at noon?", userId: "U_SAM" },
  ...over,
});

test("the shortcut sends the message from its payload when b can't read the channel", async () => {
  // No history or replies access: Slack's not_in_channel, which is what makes the payload matter.
  responses["conversations.history"] = () => ({ ok: false, error: "not_in_channel" });
  responses["conversations.replies"] = () => ({ ok: false, error: "not_in_channel" });

  assert.deepEqual(await handleSaveShortcut({ shortcut: shortcut(), slack, send, reader: async () => undefined }), { status: "sent" });

  const { message, options } = sent[0]!;
  assert.match(message, /sam: lunch at noon\?/);
  assert.match(message, /<#C999>/);
  assert.deepEqual(options.target, { channelId: "D_OWNER" });
  // Same key as the reaction, so using both on one message reaches b once.
  assert.equal(options.idempotencyKey, "save-reaction:C999:200.1");
});

test("the shortcut ignores guests, other shortcuts, and global shortcuts", async () => {
  responses = {};
  for (const s of [shortcut({ user: { id: "U_SAM" } }), shortcut({ callbackId: "other" }), shortcut({ type: "shortcut" })]) {
    assert.deepEqual(await handleSaveShortcut({ shortcut: s, slack, send }), { status: "ignored" });
  }
  assert.equal(sent.length, 0);
});

test("when b can't see the channel, the reaction reads the thread with the owner's own account", async () => {
  responses["conversations.history"] = () => ({ ok: false, error: "not_in_channel" });
  responses["conversations.replies"] = () => ({ ok: false, error: "not_in_channel" });
  responses["chat.getPermalink"] = () => ({ ok: false, error: "channel_not_found" });
  const asOwner: string[] = [];
  const thread = [
    { ts: "300.1", user: "U_SAM", text: "who has the keys?", reply_count: 1, thread_ts: "300.1" },
    { ts: "300.2", user: "U_ANA", text: "me", thread_ts: "300.1" },
  ];
  const ownerApi = {
    async request(op: string, body: unknown) {
      asOwner.push(op);
      const b = body as Record<string, unknown>;
      if (op === "conversations.history") return { ok: true, messages: [thread[0]] };
      if (op === "conversations.replies") return { ok: true, messages: b.latest ? [thread[0]] : thread };
      if (op === "chat.getPermalink") return { ok: true, permalink: "https://hc.slack.com/archives/C777/p3001" };
      return { ok: false };
    },
  };

  await handleSaveReaction({
    event: reaction({ item: { type: "message", channel: "C777", ts: "300.1" } }),
    slack,
    send,
    reader: async () => ownerApi,
  });

  const { message, options } = sent[0]!;
  assert.match(message, /sam: who has the keys\?/);
  assert.match(message, /ana: me/);
  assert.match(message, /Link: https:\/\/hc\.slack\.com\/archives\/C777\/p3001/);
  // The DM to the owner still goes through b's bot.
  assert.deepEqual(options.target, { channelId: "D_OWNER" });
  assert.ok(!asOwner.includes("conversations.open"));
});
