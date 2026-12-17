// Slack link formatting, with no network at all: a channel ID or a ts has to come out clickable, and
// a link that's already a link has to come out unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  channelMention,
  channelName,
  isChannelId,
  messagePermalink,
  normalizeTs,
  parseRef,
  userMention,
} from "../agent/lib/slack/slack-links.ts";

const C = "C08T6CY7S10";
const D = "D08T6CY7S10";
const TS = "1796973139.817189";

test("a channel becomes a mention that renders its name and clicks", () => {
  assert.equal(channelMention(C), `<#${C}>`);
  assert.equal(channelMention(` ${C.toLowerCase()} `), `<#${C}>`);
  assert.equal(userMention("u08r4kdl6uf"), "<@U08R4KDL6UF>");
});

test("channel, private channel, and DM IDs are recognised, and junk isn't", () => {
  for (const id of ["C08T6CY7S10", "C0266FRGM", "G0ABCDEFG", D, "c08t6cy7s10"]) assert.equal(isChannelId(id), true, id);
  // A channel name, a user ID, a bare ts, and a short or digitless ID are all not channel IDs. The
  // digit and length checks are what stop "general" and "g2024" from passing as one.
  for (const junk of ["", "#general", "general", "GENERAL", "g2024", "U08R4KDL6UF", "C08", "1796973139.817189"]) {
    assert.equal(isChannelId(junk), false, junk);
  }
});

test("a ts normalises with or without the dot, with or without a p, or from a whole permalink", () => {
  assert.equal(normalizeTs(TS), TS);
  assert.equal(normalizeTs("1796973139817189"), TS);
  assert.equal(normalizeTs("p1796973139817189"), TS);
  assert.equal(normalizeTs(`  ${TS}  `), TS);
  assert.equal(normalizeTs(`https://hackclub.slack.com/archives/${C}/p1796973139817189`), TS);
  // A short fractional part is microseconds too, padded rather than rejected.
  assert.equal(normalizeTs("1796973139.8"), "1796973139.800000");
});

test("a malformed ts is undefined instead of an exception", () => {
  for (const junk of ["", "   ", "hello", "123", "#general", C, "1796973139.", ".817189", "p"]) {
    assert.equal(normalizeTs(junk), undefined, junk);
  }
});

test("parseRef reads mentions, links, and bare IDs", () => {
  assert.deepEqual(parseRef(`<#${C}>`), { kind: "channel", channel: C });
  assert.deepEqual(parseRef(`<#${C}|general>`), { kind: "channel", channel: C });
  assert.deepEqual(parseRef("<@U08R4KDL6UF>"), { kind: "user", user: "U08R4KDL6UF" });
  assert.deepEqual(parseRef(C), { kind: "channel", channel: C });
  assert.deepEqual(parseRef(` ${C.toLowerCase()} `), { kind: "channel", channel: C });
  assert.deepEqual(parseRef(`https://hackclub.slack.com/archives/${C}/p1796973139817189`), {
    kind: "message",
    channel: C,
    ts: TS,
  });
  assert.deepEqual(parseRef(`https://hackclub.slack.com/archives/${C}`), { kind: "channel", channel: C });
});

test("a name is not a ref: it needs a lookup, so parseRef leaves it alone", () => {
  for (const name of ["#general", "general", "# raygen-s-room", ""]) assert.equal(parseRef(name), undefined, name);
});

test("a message permalink is the /archives/ form, and stays the same link back in", () => {
  const link = `https://hackclub.slack.com/archives/${C}/p1796973139817189`;
  assert.equal(messagePermalink(C, TS), link);
  assert.equal(messagePermalink(C, "1796973139817189"), link);
  assert.equal(messagePermalink(`<#${C}>`.slice(2, -1), TS), link);
  // Idempotent: feeding the link back through, as channel and as ts, gives the same link.
  assert.equal(messagePermalink(parseRef(link)!.channel, parseRef(link)!.kind === "message" ? parseRef(link)!.ts : ""), link);
  assert.equal(messagePermalink(C, link), link);
});

test("a DM's permalink still lives under /archives/", () => {
  assert.equal(messagePermalink(D, TS), `https://hackclub.slack.com/archives/${D}/p1796973139817189`);
});

test("never throws on a malformed channel or ts", () => {
  assert.equal(messagePermalink("general", TS), undefined);
  assert.equal(messagePermalink(C, "not a ts"), undefined);
  assert.equal(messagePermalink("", ""), undefined);
});

test("a channel name loses its # and its case, so a lookup can match it", () => {
  assert.equal(channelName("#General"), "general");
  assert.equal(channelName("  #raygen-s-room "), "raygen-s-room");
  assert.equal(channelName("general"), "general");
});

// The tool itself, against a stubbed Slack Web API: one lookup for a name, one for a DM's person, and
// a clear error rather than an exception for a malformed ts. No real Slack call happens here.
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
process.env.VERCEL_OIDC_TOKEN = `${b64({ alg: "none" })}.${b64({ exp: 9999999999, project_id: "p", owner_id: "t" })}.x`;
const { default: slackLink } = await import("../agent/tools/slack_link.ts");

let conversations: object[] = [];
let dmUser: string | undefined;
const asked: string[] = [];
globalThis.fetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  if (url.hostname === "api.vercel.com") return Response.json({ token: "xoxb-test", expiresAt: Date.now() + 3_600_000 });
  const method = url.pathname.slice(5);
  asked.push(method);
  if (method === "users.conversations") return Response.json({ ok: true, channels: conversations });
  if (method === "conversations.info") {
    return Response.json(dmUser ? { ok: true, channel: { id: url.searchParams.get("channel"), user: dmUser } } : { ok: false, error: "channel_not_found" });
  }
  return Response.json({ ok: false, error: "unknown_method" });
}) as typeof fetch;

const owner = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
const guest = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const call = async (input: { channel: string; ts: string }, auth: object = owner) => {
  const resolve = (slackLink as any)[Object.getOwnPropertySymbols(slackLink)[0]!];
  const ctx = { session: { auth: { current: auth } }, abortSignal: new AbortController().signal };
  const tool = await resolve(ctx);
  return tool.execute(input, ctx);
};

test("a bare channel ID comes back as a mention with no lookup at all", async () => {
  asked.length = 0;
  conversations = [];
  assert.deepEqual(await call({ channel: C, ts: "" }), { channelId: C, channel: `<#${C}>` });
  assert.deepEqual(asked, []);
});

test("a channel name is looked up once and matched without its # or case", async () => {
  asked.length = 0;
  conversations = [{ id: C, name: "b-testing" }];
  const out = await call({ channel: "#B-Testing", ts: "" });
  assert.deepEqual(out, { channelId: C, channel: `<#${C}>` });
  assert.deepEqual(asked, ["users.conversations"]);
});

test("a ts, a dotless ts, and a permalink all give the same message link", async () => {
  const link = `https://hackclub.slack.com/archives/${C}/p1796973139817189`;
  for (const ts of [TS, "1796973139817189", link]) {
    assert.deepEqual(await call({ channel: C, ts }), { channelId: C, channel: `<#${C}>`, message: link, permalink: link });
  }
  // A permalink passed as the channel carries its own ts.
  assert.deepEqual(await call({ channel: link, ts: "" }), { channelId: C, channel: `<#${C}>`, message: link, permalink: link });
});

test("a DM returns the person's mention, since a D id has no channel mention", async () => {
  asked.length = 0;
  dmUser = "U08R4KDL6UF";
  conversations = [];
  assert.deepEqual(await call({ channel: D, ts: TS }), {
    channelId: D,
    channel: "<@U08R4KDL6UF>",
    dm: { person: "U08R4KDL6UF" },
    message: `https://hackclub.slack.com/archives/${D}/p1796973139817189`,
    permalink: `https://hackclub.slack.com/archives/${D}/p1796973139817189`,
  });
  assert.deepEqual(asked, ["conversations.info"]);
});

test("a malformed ts is an error string, not a throw", async () => {
  const out = await call({ channel: C, ts: "yesterday" });
  assert.match(out.error, /isn't a Slack ts/);
});

test("guests get the tool, and only see public channels while resolving a name", async () => {
  asked.length = 0;
  conversations = [{ id: C, name: "b-testing" }];
  assert.deepEqual(await call({ channel: "b-testing", ts: "" }, guest), { channelId: C, channel: `<#${C}>` });
  assert.deepEqual(asked, ["users.conversations"]);
});
