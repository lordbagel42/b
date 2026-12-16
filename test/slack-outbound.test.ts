// b's own Slack posts have to be in the conversation they landed in. eve records the reply a turn
// streams and nothing else, so a notice DMed outside a turn (the bug report notice, report
// r_6814ea63ba) left the next turn answering blind: raygen replied to it and b didn't know what they
// were replying to ("i want ALL messages your account sends included in your context").
// lib/slack/slack-outbound.ts keeps those posts in Postgres under their Slack ts and hands the unread ones
// back as `history` plus one `context` line on the next inbound message. These checks pin the record
// and the claim; the db helper is stubbed in memory, so nothing touches Postgres or Slack.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

type Row = {
  id: number;
  channel_id: string;
  thread_ts: string;
  message_ts: string;
  text: string;
  source: string;
  seen_at: string | null;
};

const state: { rows: Row[]; nextId: number; queries: { sql: string; params: unknown[] }[] } = {
  rows: [],
  nextId: 1,
  queries: [],
};
(globalThis as any).__slackOutboundStub = state;

// The Chat SDK bot every Slack send goes through: it records what was posted and hands back a ts.
type Post = { threadId: string; payload: Record<string, unknown>; ts: string };
const bot: { posts: Post[]; edits: { threadId: string; ts: string; payload: Record<string, unknown> }[]; opened: string[]; at: number } = {
  posts: [],
  edits: [],
  opened: [],
  at: 1_796_973_200_000_000,
};
(globalThis as any).__slackBotStub = bot;
process.env.POSTGRES_URL = "postgres://stub/none";
// Read at import time by bug-reaction, so it has to be set before the module loads.
process.env.B_OWNER_SLACK_ID = "U_OWNER";

const dbStubSource = `
const state = globalThis.__slackOutboundStub;
const scopeOf = (sql) =>
  sql.includes("(thread_ts = $2 or message_ts = $2)") ? "thread" : sql.includes("thread_ts = ''") ? "top" : "channel";
async function query(sql, params = []) {
  state.queries.push({ sql, params });
  if (/create table/i.test(sql)) return { rows: [], rowCount: 0 };
  if (/^\\s*insert into b_slack_outbound/i.test(sql)) {
    const [channel_id, thread_ts, message_ts, text, source] = params;
    const found = state.rows.find((row) => row.channel_id === channel_id && row.message_ts === message_ts);
    if (found) Object.assign(found, { text, source });
    else state.rows.push({ id: state.nextId++, channel_id, thread_ts, message_ts, text, source, seen_at: null });
    return { rows: [], rowCount: 1 };
  }
  if (/update b_slack_outbound set text/i.test(sql)) {
    const [channel_id, message_ts, text] = params;
    for (const row of state.rows) if (row.channel_id === channel_id && row.message_ts === message_ts) row.text = text;
    return { rows: [], rowCount: 1 };
  }
  if (/delete from b_slack_outbound/i.test(sql)) {
    const [channel_id, message_ts] = params;
    state.rows = state.rows.filter((row) => !(row.channel_id === channel_id && row.message_ts === message_ts));
    return { rows: [], rowCount: 1 };
  }
  if (/update b_slack_outbound set seen_at/i.test(sql)) {
    const [channel_id, ...rest] = params;
    const limit = rest.pop();
    const thread = scopeOf(sql) === "thread" ? rest[0] : undefined;
    const scope = scopeOf(sql);
    const unread = state.rows
      .filter(
        (row) =>
          row.channel_id === channel_id &&
          row.seen_at === null &&
          (scope === "channel" ||
            (scope === "thread" ? row.thread_ts === thread || row.message_ts === thread : row.thread_ts === "")),
      )
      .sort((a, b) => b.id - a.id)
      .slice(0, limit);
    for (const row of unread) row.seen_at = new Date().toISOString();
    return {
      rows: unread.map(({ message_ts, thread_ts, text, source }) => ({ message_ts, thread_ts, text, source })),
      rowCount: unread.length,
    };
  }
  throw new Error("unexpected query: " + sql);
}
export async function db() {
  return { query };
}
`;

// A fake Chat SDK bot: the thread id it was handed, the payload, and a fresh ts for every post.
const slackBotStubSource = `
const state = globalThis.__slackBotStub;
const ts = () => {
  state.at += 1000;
  const seconds = Math.floor(state.at / 1e6);
  const micros = state.at % 1e6;
  return seconds + "." + String(micros).padStart(6, "0");
};
export async function slackBot() {
  return {
    thread: (threadId) => ({
      post: async (payload) => {
        const at = ts();
        state.posts.push({ threadId, payload, ts: at });
        return { id: at };
      },
    }),
    openDM: async (userId) => {
      state.opened.push(userId);
      return { id: "slack:D0CQMLNKJN9:" };
    },
    getAdapter: () => ({ editMessage: async (threadId, at, payload) => state.edits.push({ threadId, ts: at, payload }) }),
  };
}
export async function slackThreadId(metadata) {
  if (!metadata || !metadata.channelId || String(metadata.channelId).includes(":")) return null;
  return "slack:" + metadata.channelId + ":" + (metadata.threadTs || "");
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "slack-outbound-test:db", shortCircuit: true };
    if (/(^|\/)slack-bot\.(js|ts)$/.test(specifier)) return { url: "slack-outbound-test:bot", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "slack-outbound-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    if (url === "slack-outbound-test:bot") return { format: "module", source: slackBotStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { cardText, forgetPost, postedText, rememberPost, revisePost, unreadTurns } = await import("../agent/lib/slack/slack-outbound.ts");
const { parseSlackThreadId } = await import("../agent/lib/slack/slack-thread.ts");
const { post } = await import("../agent/lib/outbound.ts");
const { handleBugReaction } = await import("../agent/lib/slack/bug-reaction.ts");

const DM = "D0CQMLNKJN9";
const CHANNEL = "C08T6CY7S10";
const NOTICE = "filed as r_6814ea63ba";

/** The rows the stub holds, as the record has them. */
const rows = () => state.rows.map(({ channel_id, thread_ts, message_ts, text, source }) => ({ channel_id, thread_ts, message_ts, text, source }));

test.beforeEach(() => {
  state.rows.length = 0;
  state.nextId = 1;
  state.queries.length = 0;
  bot.posts.length = 0;
  bot.edits.length = 0;
  bot.opened.length = 0;
});

test("a thread id names the channel and the thread it posts into", () => {
  assert.deepEqual(parseSlackThreadId(`slack:${DM}:`), { channelId: DM, threadTs: "" });
  assert.deepEqual(parseSlackThreadId(`slack:${CHANNEL}:1796973139.817189`), { channelId: CHANNEL, threadTs: "1796973139.817189" });
  assert.equal(parseSlackThreadId("photon:space:agent:direct"), null);
  assert.deepEqual(parseSlackThreadId("slack:C08T6CY7S10"), { channelId: "C08T6CY7S10", threadTs: "" }, "no trailing thread reads as top level");
  assert.equal(parseSlackThreadId("slack:C08T6CY7S10:not-a-ts"), null);
});

test("the bug notice DMed to raygen is in the DM's next turn, with the ts it was given", async () => {
  // Exactly what lib/slack/bug-reaction.ts does after chat.postMessage returns.
  await rememberPost({ threadId: `slack:${DM}:`, ts: "1796973139.817189", text: NOTICE, source: "the bug report notice" });
  assert.deepEqual(rows(), [
    { channel_id: DM, thread_ts: "", message_ts: "1796973139.817189", text: NOTICE, source: "the bug report notice" },
  ]);

  // Then raygen replies. A DM is one conversation, so the notice comes back however they threaded it.
  const turn = await unreadTurns(DM, "1796973200.123456");
  assert.ok(turn, "the next turn gets what b posted");
  assert.deepEqual(turn.history, [{ id: "slack-post-1796973139-817189", role: "assistant", text: NOTICE }]);
  assert.match(turn.notice, /your own Slack account posted this/);
  assert.match(turn.notice, /slack ts 1796973139\.817189/);
  assert.match(turn.notice, /top level/);
  assert.match(turn.notice, /the bug report notice/);

  // Read once, not twice: a post never shows up in two turns.
  assert.equal(await unreadTurns(DM, "1796973300.000001"), null);
});

test("a thread-targeted send comes back in that thread only", async () => {
  const thread = "1796973139.817189";
  await rememberPost({ threadId: `slack:${CHANNEL}:${thread}`, ts: "1796973140.000002", text: "live log for the helper", source: "post_file" });
  assert.equal(rows()[0]?.thread_ts, thread, "a threaded send keeps its thread_ts");

  // The next message in that thread carries the thread's root ts, which is what it is claimed by.
  assert.equal((await unreadTurns(CHANNEL, thread))?.history.length, 1, "the thread it is in sees it");
  assert.equal(await unreadTurns(CHANNEL, "1796973000.000004"), null, "another thread in the same channel doesn't");
  assert.equal(await unreadTurns(DM, "1796973000.000005"), null, "and neither does a DM, even with the same ts");
});

test("a message b posted top level is context for the thread hanging off it", async () => {
  await rememberPost({ threadId: `slack:${CHANNEL}:`, ts: "1796973139.817189", text: "the file you asked for", source: "post_file" });
  assert.equal((await unreadTurns(CHANNEL, "1796973139.817189"))?.history[0]?.text, "the file you asked for");
});

test("a top level post is not context for an unrelated channel thread", async () => {
  await rememberPost({ threadId: `slack:${CHANNEL}:`, ts: "1796973139.817189", text: "hello channel" });
  assert.equal(await unreadTurns(CHANNEL, "1796000000.000001"), null);
  assert.equal((await unreadTurns(CHANNEL, ""))?.history[0]?.text, "hello channel", "a top level message sees top level posts");
});

test("nothing is recorded for a send that isn't a Slack thread, and a bad ts is refused", async () => {
  await rememberPost({ threadId: "photon:space:agent:direct", ts: "1796973139.817189", text: "texted you" });
  await rememberPost({ threadId: `slack:${DM}:`, ts: "not-a-ts", text: "broken" });
  assert.deepEqual(rows(), []);
});

test("the same message is recorded once, even if a retry posts the same ts", async () => {
  await rememberPost({ threadId: `slack:${DM}:`, ts: "1796973139.817189", text: NOTICE });
  await rememberPost({ threadId: `slack:${DM}:`, ts: "1796973139.817189", text: NOTICE });
  assert.equal(rows().length, 1);
  assert.equal((await unreadTurns(DM, "1796973200.000001"))?.history.length, 1);
});

test("history entries are valid eve history: unique ids it accepts, one per post, oldest first", async () => {
  await rememberPost({ threadId: `slack:${DM}:`, ts: "1796973139.817189", text: "first" });
  await rememberPost({ threadId: `slack:${DM}:`, ts: "1796973140.000001", text: "second" });
  const turn = await unreadTurns(DM, "1796973200.000001");
  assert.ok(turn);
  assert.deepEqual(turn.history.map((entry) => entry.text), ["first", "second"]);
  for (const entry of turn.history) {
    assert.equal(entry.role, "assistant", "b's own words, recorded as b's turn");
    assert.match(entry.id, /^[a-zA-Z0-9_-]{1,64}$/u, "eve's session history only takes those ids");
  }
  assert.equal(new Set(turn.history.map((entry) => entry.id)).size, 2);
  assert.match(turn.notice, /posted these/);
});

test("an edited post says what Slack says now, and a deleted one is gone", async () => {
  await rememberPost({ threadId: `slack:${CHANNEL}:1796973139.817189`, ts: "1796973140.000002", text: "fild as r_1" });
  await revisePost(`slack:${CHANNEL}:`, "1796973140.000002", "filed as r_1");
  assert.equal(rows()[0]?.text, "filed as r_1");
  await forgetPost(`slack:${CHANNEL}:`, "1796973140.000002");
  assert.deepEqual(rows(), []);
  assert.equal(await unreadTurns(CHANNEL, "1796973139.817189"), null);
});

test("a long post is clipped for the turn, with the cut said out loud", () => {
  const long = "x".repeat(4000);
  const clipped = postedText(long, "a card you posted");
  assert.ok(clipped.length < 4000 
    && clipped.includes("[cut here: the rest of this a card you posted was too long to keep]"));
  assert.equal(postedText("  short\n\n\n\ntext  "), "short\n\ntext");
});

test("a card's words are what the record keeps, not its layout", () => {
  const text = cardText({
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Boise", subtitle: "now" }, children: ["f", "tbl", "act"] },
      f: { type: "Fields", props: {}, children: ["f1", "f2"] },
      f1: { type: "Field", props: { label: "humidity", value: "38%" } },
      f2: { type: "Field", props: { label: "wind", value: "7 mph" } },
      tbl: { type: "Table", props: { headers: ["run", "ok"], rows: [["1", "yes"], ["2", "no"]] } },
      act: { type: "Actions", props: {}, children: ["b1"] },
      b1: { type: "Button", props: { id: "rerun", label: "Rerun" } },
    },
  });
  assert.match(text, /Boise/);
  assert.match(text, /humidity: 38%/);
  assert.match(text, /table run \| ok/);
  assert.match(text, /1 \| yes/);
  assert.match(text, /\[button: Rerun\]/);
  assert.doesNotMatch(text, /\{\{|\[\{"type"/, "no layout json");
  assert.equal(cardText({ root: "missing", elements: {} }), "");
});

test("a Slack send through the outbound helper is recorded with the ts Slack handed back", async () => {
  const sent = await post("slack", `slack:${DM}:`, "the file you asked for", [{ data: Buffer.from("x"), filename: "plan.txt" }], "", "post_file");
  assert.deepEqual(rows(), [
    {
      channel_id: DM,
      thread_ts: "",
      message_ts: sent.messageId,
      text: "the file you asked for\n[file: plan.txt]",
      source: "post_file",
    },
  ]);
  // eve records its own streamed replies; this is the other half, so the next turn can read a reply.
  const turn = await unreadTurns(DM, "1796973201.000001");
  assert.deepEqual(turn?.history, [{ id: `slack-post-${sent.messageId.replace(".", "-")}`, role: "assistant", text: "the file you asked for\n[file: plan.txt]" }]);
});

test("a threaded send records the thread it went to, not just the channel", async () => {
  const thread = "1796973139.817189";
  await post("slack", `slack:${CHANNEL}:${thread}`, "noted", [], "", "send_message");
  assert.equal(rows()[0]?.thread_ts, thread);
  assert.equal((await unreadTurns(CHANNEL, thread))?.history[0]?.text, "noted");
});

test("the owner's :bug: reaction leaves its DM notice in that DM's next turn", async () => {
  const calls: { op: string; body: Record<string, unknown> }[] = [];
  const responses: Record<string, unknown> = {
    "conversations.history": { ok: true, messages: [{ ts: "1796933117.245189", user: "U_GUEST", text: "the printer is on fire" }] },
    "conversations.replies": { ok: true, messages: [{ ts: "1796933117.245189", user: "U_GUEST", text: "the printer is on fire" }] },
    "users.info": { ok: true, user: { name: "sam", profile: { display_name: "sam" } } },
    "chat.getPermalink": { ok: true, permalink: "https://hc.slack.com/archives/C123/p1796933117245189" },
    "conversations.open": { ok: true, channel: { id: DM } },
    "chat.postMessage": { ok: true, ts: "1796933117.900000" },
  };
  const slack = {
    async request(op: string, body: unknown) {
      calls.push({ op, body: (body ?? {}) as Record<string, unknown> });
      return responses[op] ?? { ok: false, error: "unknown_method" };
    },
  };
  const event = {
    type: "reaction_added",
    user: "U_OWNER",
    reaction: "bug",
    item: { type: "message", channel: "C123", ts: "1796933117.245189" },
  };
  const result = await handleBugReaction({
    event,
    slack,
    file: (async () => ({ id: "r_6814ea63ba" })) as never,
    claim: async () => true,
    finish: async () => undefined,
  });
  assert.deepEqual(result, { status: "filed", reportId: "r_6814ea63ba" });

  // The DM notice is in Slack, and in that DM's record under the ts it got.
  const notice = String(calls.find((call) => call.op === "chat.postMessage" && call.body.channel === DM)?.body.text);
  assert.match(notice, /r_6814ea63ba/);
  const turn = await unreadTurns(DM, "1796933200.000001");
  assert.equal(turn?.history[0]?.text, notice);
  assert.match(turn!.notice, /slack ts 1796933117\.900000/);
  assert.match(turn!.notice, /the bug report notice/);
});

test("posting a card records what the card said", async () => {
  const showCard = (await import("../agent/tools/show_card.ts")).default as unknown as {
    execute: (input: unknown, ctx: unknown) => Promise<{ posted: boolean; messageId: string }>;
  };
  const ctx = {
    session: { auth: { current: { authenticator: "slack", principalId: "U_OWNER", attributes: { role: "owner" } } } },
    channel: { metadata: { channelId: DM, codeChannel: true, triggeringMessageTs: "1796973139.817189" } },
    abortSignal: new AbortController().signal,
  };
  const out = await showCard.execute(
    {
      elements: [
        { type: "Card", props: { title: "Nightly runs" }, children: ["t"] },
        { id: "t", type: "Text", props: { content: "**3 of 5** failed last night" } },
      ],
      channel: "",
      thread_ts: "",
    },
    ctx,
  );
  assert.equal(out.posted, true);
  assert.equal(rows()[0]?.message_ts, out.messageId);
  assert.equal(rows()[0]?.text, "Nightly runs\n**3 of 5** failed last night");
  assert.equal((await unreadTurns(DM, "1796973200.000002"))?.history[0]?.text, rows()[0]?.text);
});

test("a reply posted into a DM thread by reply_in_thread is recorded, and its edit is not doubled", async () => {
  const replyInThread = (await import("../agent/tools/reply_in_thread.ts")).default as unknown as {
    execute: (input: unknown, ctx: unknown) => Promise<{ posted: boolean; threadTs: string; messageId: string }>;
  };
  const ctx = {
    session: { auth: { current: { authenticator: "slack", principalId: "U_OWNER", attributes: { role: "owner" } } } },
    channel: { metadata: { channelId: DM, codeChannel: true, triggeringMessageTs: "1796973139.817189" } },
    abortSignal: new AbortController().signal,
  };
  const out = await replyInThread.execute({ text: "here's the long version" }, ctx);
  assert.equal(out.posted, true);
  assert.deepEqual(rows(), [
    {
      channel_id: DM,
      thread_ts: "1796973139.817189",
      message_ts: out.messageId,
      text: "here's the long version",
      source: "a reply you put in the thread",
    },
  ]);
});
