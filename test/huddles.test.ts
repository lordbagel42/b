// Runs b's Slack huddle tools against a stubbed user-session API: registration, missing-token
// degradation, channel parsing, and the join/status/leave calls. No Slack workspace is touched.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const { default: join } = await import("../agent/tools/huddle_join.ts");
const { default: leave } = await import("../agent/tools/huddle_leave.ts");
const { default: status } = await import("../agent/tools/huddle_status.ts");
const { clearHuddleSessions, huddleConfig, parseHuddleTarget } = await import("../agent/lib/huddles.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const owner: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
const guest: Auth = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const ctx = (auth: Auth) => ({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });
// The tool each file installs for this caller, or null.
async function resolve(dynamic: object, auth: Auth): Promise<any> {
  const fn = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]!];
  return fn(ctx(auth));
}

type Call = { method: string; host: string; body: Record<string, string>; cookie?: string };
const calls: Call[] = [];
let replies: Record<string, object> = {};
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = url.pathname.replace(/^\/api\//, "");
  const headers = new Headers(init?.headers);
  calls.push({
    method,
    host: url.host,
    body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
    ...(headers.get("cookie") ? { cookie: headers.get("cookie")! } : {}),
  });
  return Response.json(replies[method] ?? { ok: false, error: "unknown_method" });
}) as typeof fetch;

const joined = {
  ok: true,
  call: {
    call_id: "R1",
    free_willy: {
      meeting: { MeetingId: "m1", MediaRegion: "eu-central-1" },
      attendee: { AttendeeId: "a1", JoinToken: "JOINTOKEN-secret" },
    },
  },
  huddle: {
    id: "R1",
    channels: ["C0123ABCD"],
    thread_root_ts: "1700000000.000100",
    huddle_link: "https://app.slack.com/huddle/T1/C1",
    participants: [],
  },
};

beforeEach(() => {
  calls.length = 0;
  replies = {};
  clearHuddleSessions();
  delete process.env.SLACK_USER_TOKEN;
  delete process.env.SLACK_USER_COOKIE;
  delete process.env.SLACK_USER_API_BASE;
  process.env.SLACK_USER_TOKEN = "xoxp-test";
  process.env.SLACK_USER_COOKIE = "xoxd-test";
  replies["auth.test"] = { ok: true, user_id: "U9", url: "https://hackclub.slack.com/" };
});

test("huddle tools are owner-only", async () => {
  for (const tool of [join, leave, status]) {
    assert.equal(await resolve(tool, guest), null);
    assert.ok(await resolve(tool, owner));
  }
});

test("with no user token the tools say huddles aren't configured and call nothing", async () => {
  delete process.env.SLACK_USER_TOKEN;
  assert.equal(huddleConfig().configured, false);

  const out = await (await resolve(join, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.configured, false);
  assert.equal(out.sessionAllocated, false);
  assert.match(out.error, /SLACK_USER_TOKEN/);

  const left = await (await resolve(leave, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(left.left, false);
  assert.match(left.error, /SLACK_USER_TOKEN/);

  const state = await (await resolve(status, owner)).execute({}, ctx(owner));
  assert.equal(state.configured, false);
  assert.deepEqual(state.sessions, []);
  assert.equal(calls.length, 0);
});

test("a channel ID, a mention, a permalink, or a huddle link all name the channel", () => {
  assert.deepEqual(parseHuddleTarget("C0123ABCD"), { channel: "C0123ABCD" });
  assert.deepEqual(parseHuddleTarget("<#C0123ABCD|general>"), { channel: "C0123ABCD" });
  assert.deepEqual(parseHuddleTarget("https://hackclub.slack.com/archives/C0123ABCD/p1700000000000100"), { channel: "C0123ABCD" });
  assert.deepEqual(parseHuddleTarget("https://app.slack.com/huddle/T0123ABCD/C0123ABCD"), { channel: "C0123ABCD" });
  assert.ok("error" in parseHuddleTarget(""));
  assert.ok("error" in parseHuddleTarget("general"));
  assert.ok("error" in parseHuddleTarget("https://example.com/archives/C0123ABCD"));
  assert.ok("error" in parseHuddleTarget("https://hackclub.slack.com/archives/"));
});

test("joining allocates the huddle's meeting and never leaks the Chime join token", async () => {
  replies["rooms.canJoinHuddle"] = { ok: true };
  replies["rooms.join"] = joined;
  replies["users.profile.get"] = { ok: true, profile: { huddle_state: "default_unset" } };

  const out = await (await resolve(join, owner)).execute({ channel: "<#C0123ABCD|general>" }, ctx(owner));
  assert.equal(out.sessionAllocated, true);
  assert.equal(out.channel, "C0123ABCD");
  assert.equal(out.account, "U9");
  assert.equal(out.callId, "R1");
  assert.equal(out.threadTs, "1700000000.000100");
  assert.equal(out.inHuddle, false);
  assert.equal(out.audioConnected, false);
  assert.match(out.note, /not in this huddle/);
  assert.doesNotMatch(JSON.stringify(out), /JOINTOKEN/);

  // The account's workspace host (from auth.test), a user token in the body, and the d cookie.
  const joinCall = calls.find((c) => c.method === "rooms.join")!;
  assert.equal(joinCall.host, "hackclub.slack.com");
  assert.deepEqual(joinCall.body, { token: "xoxp-test", channel_id: "C0123ABCD", regions: "", multidevice: "true" });
  assert.equal(joinCall.cookie, "d=xoxd-test");
  assert.deepEqual(calls.find((c) => c.method === "rooms.canJoinHuddle")!.body, { token: "xoxp-test", channel_id: "C0123ABCD", regions: "" });

  // The local view remembers the session, without audio.
  const state = await (await resolve(status, owner)).execute({}, ctx(owner));
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].channel, "C0123ABCD");
  assert.equal(state.sessions[0].audioConnected, false);
});

test("Slack refusing the channel says the account has to be in it", async () => {
  replies["rooms.canJoinHuddle"] = { ok: false, error: "not_in_channel" };
  const out = await (await resolve(join, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.sessionAllocated, false);
  assert.match(out.error, /not_in_channel/);
  assert.match(out.error, /member of the channel/);
  assert.equal(calls.some((c) => c.method === "rooms.join"), false);
});

test("a call that isn't backed by Chime is refused instead of joined", async () => {
  replies["rooms.canJoinHuddle"] = { ok: true };
  replies["rooms.join"] = { ok: true, call: { call_id: "R2" }, huddle: { id: "R2", channels: ["C0123ABCD"] } };
  const out = await (await resolve(join, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.sessionAllocated, false);
  assert.match(out.error, /legacy/);
});

test("status reports Slack's own huddle state for the account", async () => {
  replies["users.profile.get"] = { ok: true, profile: { huddle_state: "in_a_huddle", huddle_state_channel_id: "C0123ABC9" } };
  const out = await (await resolve(status, owner)).execute({}, ctx(owner));
  assert.equal(out.configured, true);
  assert.equal(out.account, "U9");
  assert.equal(out.inHuddle, true);
  assert.equal(out.channel, "C0123ABC9");
  assert.equal(out.huddleState, "in_a_huddle");
});

test("a leave from a session that never had audio is nothing to leave, not an error", async () => {
  replies["rooms.canJoinHuddle"] = { ok: true };
  replies["rooms.join"] = joined;
  replies["users.profile.get"] = { ok: true, profile: { huddle_state: "default_unset" } };
  await (await resolve(join, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));

  replies["rooms.leave"] = { ok: false, error: "invalid_arguments" };
  const out = await (await resolve(leave, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.left, false);
  assert.match(out.note, /nothing to leave/);
  assert.deepEqual(calls.find((c) => c.method === "rooms.leave")!.body, {
    token: "xoxp-test",
    channel_id: "C0123ABCD",
    call_id: "R1",
    attendee_id: "a1",
    reason: "b left the huddle",
  });

  const state = await (await resolve(status, owner)).execute({}, ctx(owner));
  assert.deepEqual(state.sessions, []);
});

test("a leave Slack accepts is reported as left", async () => {
  replies["rooms.leave"] = { ok: true };
  const out = await (await resolve(leave, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.deepEqual(out, { configured: true, left: true, channel: "C0123ABCD" });
});

test("a real leave failure is reported, not swallowed", async () => {
  replies["rooms.leave"] = { ok: false, error: "ratelimited" };
  const out = await (await resolve(leave, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.left, false);
  assert.match(out.error, /ratelimited/);
});

test("a user token Slack rejects is reported plainly", async () => {
  replies["auth.test"] = { ok: false, error: "invalid_auth" };
  const out = await (await resolve(join, owner)).execute({ channel: "C0123ABCD" }, ctx(owner));
  assert.equal(out.sessionAllocated, false);
  assert.match(out.error, /user token doesn't work: auth\.test failed: invalid_auth/);
  assert.equal(calls.length, 1);
});
