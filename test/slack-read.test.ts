// Runs b's Slack read tools against a stubbed Slack Web API and Vercel Connect token endpoint.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// Vercel Connect needs an OIDC token to ask for the bot token; any unexpired JWT shape will do here.
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
process.env.VERCEL_OIDC_TOKEN = `${b64({ alg: "none" })}.${b64({ exp: 9999999999, project_id: "p", owner_id: "t" })}.x`;

const { default: history } = await import("../agent/tools/slack_channel_history.ts");
const { default: replies } = await import("../agent/tools/slack_thread_replies.ts");
const { default: channels } = await import("../agent/tools/slack_channels.ts");
const { default: names } = await import("../agent/tools/slack_user_names.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const owner: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
const guest: Auth = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const ctx = (auth: Auth) => ({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });
async function resolve(dynamic: object, auth: Auth): Promise<any> {
  const fn = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]!];
  return fn(ctx(auth));
}

const users: Record<string, object> = {
  U1: { name: "raygen", profile: { display_name: "raygen" } },
  U9: { name: "sam", real_name: "Sam Smith", profile: { display_name: "", real_name: "Sam Smith" } },
};
let slack: Record<string, object> = {};
const calls: URL[] = [];
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.vercel.com") return Response.json({ token: "xoxb-test", expiresAt: Date.now() + 3_600_000 });
  // b's Slack calls are form-encoded POSTs (lib/slack/slack-api.ts). Fold the form into the URL, so each
  // call's parameters read from one place below.
  for (const [key, value] of new URLSearchParams(String(init?.body ?? ""))) url.searchParams.set(key, value);
  calls.push(url);
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer xoxb-test");
  const method = url.pathname.slice(5);
  if (method === "users.info") {
    const user = users[url.searchParams.get("user")!];
    return Response.json(user ? { ok: true, user } : { ok: false, error: "user_not_found" });
  }
  return Response.json(slack[method] ?? { ok: false, error: "unknown_method" });
}) as typeof fetch;
beforeEach(() => {
  calls.length = 0;
  slack = {};
});

test("guests get none of the Slack read tools; the owner gets all of them", async () => {
  for (const tool of [history, replies, channels, names]) {
    assert.equal(await resolve(tool, guest), null);
    assert.ok(await resolve(tool, owner));
  }
});

test("channel history passes paging through and resolves each author once", async () => {
  slack["conversations.history"] = {
    ok: true,
    messages: [
      { ts: "3.0", user: "U9", text: "hi", reactions: [{ name: "wave", count: 2, users: ["U1", "U9"] }] },
      { ts: "2.0", bot_id: "B1", bot_profile: { name: "deploybot" }, text: "shipped" },
      { ts: "1.0", user: "U9", text: "root", thread_ts: "1.0", reply_count: 4 },
    ],
    response_metadata: { next_cursor: "dGVhbQ==" },
  };
  const tool = await resolve(history, owner);
  const out = await tool.execute({ channel: "C1", limit: 3, oldest: "0.5", cursor: "abc" }, ctx(owner));

  const sent = calls.find((u) => u.pathname === "/api/conversations.history")!.searchParams;
  assert.deepEqual(Object.fromEntries(sent), { channel: "C1", limit: "3", oldest: "0.5", cursor: "abc" });
  assert.equal(calls.filter((u) => u.pathname === "/api/users.info").length, 1);
  assert.equal(out.nextCursor, "dGVhbQ==");
  assert.deepEqual(out.messages[0], {
    ts: "3.0",
    user: "U9",
    userName: "Sam Smith",
    text: "hi",
    threadTs: undefined,
    replyCount: undefined,
    reactions: [{ name: "wave", count: 2 }],
    files: undefined,
  });
  assert.equal(out.messages[1].userName, "deploybot");
  assert.equal(out.messages[1].user, "B1");
  assert.equal(out.messages[2].replyCount, 4);
});

test("Slack errors name the missing scope", async () => {
  slack["conversations.history"] = { ok: false, error: "missing_scope", needed: "channels:history", provided: "chat:write" };
  const tool = await resolve(history, owner);
  await assert.rejects(tool.execute({ channel: "C1" }, ctx(owner)), /missing scope: channels:history; app currently has: chat:write/);
});

test("thread replies read by channel and ts, or from a permalink", async () => {
  slack["conversations.replies"] = { ok: true, messages: [{ ts: "1733790000.000200", user: "U1", text: "root" }] };
  const tool = await resolve(replies, owner);

  const out = await tool.execute({ channel: "C1", ts: "1733790000.000200" }, ctx(owner));
  assert.equal(out.messages[0].userName, "raygen");
  assert.equal(out.nextCursor, undefined);

  await tool.execute(
    { permalink: "https://hackclub.slack.com/archives/C77/p1733800000000100?thread_ts=1733790000.000200&cid=C77" },
    ctx(owner),
  );
  await tool.execute({ permalink: "https://hackclub.slack.com/archives/C77/p1733800000000100" }, ctx(owner));
  const [, threaded, lone] = calls.filter((u) => u.pathname === "/api/conversations.replies").map((u) => u.searchParams);
  assert.equal(threaded!.get("channel"), "C77");
  assert.equal(threaded!.get("ts"), "1733790000.000200");
  assert.equal(lone!.get("ts"), "1733800000.000100");

  assert.ok((await tool.execute({ permalink: "https://example.com/x" }, ctx(owner))).error);
});

test("channels list names DMs after the other person", async () => {
  slack["users.conversations"] = {
    ok: true,
    channels: [
      { id: "C1", name: "general", topic: { value: "hello" } },
      { id: "G1", name: "secret", is_private: true },
      { id: "D1", is_im: true, user: "U1" },
    ],
  };
  const out = await (await resolve(channels, owner)).execute({}, ctx(owner));
  assert.deepEqual(out.channels, [
    { id: "C1", name: "general", type: "public", topic: "hello" },
    { id: "G1", name: "secret", type: "private", topic: undefined },
    { id: "D1", name: "DM with raygen", type: "dm", topic: undefined },
  ]);
});

test("user names map unknown IDs to null", async () => {
  const out = await (await resolve(names, owner)).execute({ users: ["u1", "U404"] }, ctx(owner));
  assert.deepEqual(out.names, { U1: "raygen", U404: null });
});

test("a rate limit is waited out once, and a refusal with an error status comes back as Slack's answer", async () => {
  const { slackRequest } = await import("../agent/lib/slack/slack-api.ts");
  const stubbed = globalThis.fetch;
  const statuses = [429, 200, 429, 429, 503];
  let attempts = 0;
  globalThis.fetch = (async (input: string | URL) => {
    if (new URL(String(input)).hostname === "api.vercel.com") return stubbed(input);
    attempts++;
    const status = statuses.shift()!;
    if (status === 200) return Response.json({ ok: true, ts: "1.0" });
    if (status === 429) return Response.json({ ok: false, error: "ratelimited" }, { status, headers: { "retry-after": "0.01" } });
    return new Response("upstream unavailable", { status });
  }) as typeof fetch;
  try {
    assert.deepEqual(await slackRequest("chat.update", { channel: "C1" }), { ok: true, ts: "1.0" });
    assert.equal(attempts, 2);
    assert.deepEqual(await slackRequest("chat.update", { channel: "C1" }), { ok: false, error: "ratelimited" });
    assert.equal(attempts, 4);
    assert.deepEqual(await slackRequest("chat.update", { channel: "C1" }), { ok: false, error: "http_503" });
  } finally {
    globalThis.fetch = stubbed;
  }
});
