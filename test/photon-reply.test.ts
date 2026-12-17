// Quoted replies on WhatsApp and iMessage: the line b is shown for a message that answers another, and
// the check before b quotes one back. No network: Photon is a local server that answers one message.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

// Photon's own shape: pho_msg_ and 26 characters of its alphabet.
const PARENT = "pho_msg_01k2m3n4p5q6r7s8t9v0w1x2y3";
const OTHER = "pho_msg_0aaaaaaaaaaaaaaaaaaaaaaaaa";
const SELF = "pho_usr_01k2m3n4p5q6r7s8t9v0w1x2y";

const asks: { method: string; url: string; version: string | undefined; auth: string | undefined; body: any }[] = [];
let answer: (path: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
// A request Photon never answers, to show the lookup gives up instead of holding up the turn.
let hang = false;
let seen = 0;

const server = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  seen++;
  asks.push({
    method: req.method ?? "",
    url: req.url ?? "",
    version: req.headers["photon-version"] as string | undefined,
    auth: req.headers.authorization,
    body: raw ? JSON.parse(raw) : undefined,
  });
  if (hang) return;
  const { status, body } = answer(req.url ?? "");
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // Set before the modules load, and to a server that is already up, so nothing here reads a real key.
  process.env.PHOTON_API_URL = `http://127.0.0.1:${port}`;
  process.env.PHOTON_PROJECT_ID = "pho_prj_01k2m3n4p5q6r7s8t9v0w1x2y";
  process.env.PHOTON_API_KEY = "pho_sk_test_key";
});

after(() => server.close());

const { contentText, describeParent, isPhotonMessageId, quotedMessage, replyContext, replyToProblem, sendQuoted } = await import(
  "../agent/lib/photon/photon-reply.ts"
);

test("only Photon's own message ids count", () => {
  assert.equal(isPhotonMessageId(PARENT), true);
  assert.equal(isPhotonMessageId(` ${PARENT} `), true);
  assert.equal(isPhotonMessageId("pho_msg_short"), false);
  assert.equal(isPhotonMessageId("wamid.HBgMNTU1"), false);
  assert.equal(isPhotonMessageId(""), false);
});

test("a parent's text is read from one text part, a group of them, or a quoted reply inside one", () => {
  assert.equal(contentText({ type: "text", format: "plain", text: "the other one" }), "the other one");
  assert.equal(contentText({ type: "group", parts: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }), "one\ntwo");
  assert.equal(contentText({ type: "reply", content: { type: "text", text: "quoted" } }), "quoted");
  assert.equal(contentText({ type: "attachment", attachmentId: "pho_att_1" }), undefined);
  assert.equal(contentText(undefined), undefined);
  // A malformed tree ends rather than recursing.
  assert.equal(contentText({ type: "reply", content: { type: "reply", content: { type: "reply", content: { type: "reply" } } } }), undefined);
});

test("the header names whose message it was, when, its id, and what it said", () => {
  const theirs = { id: PARENT, createdAt: "2026-12-11T03:12:45.000Z", content: { type: "text", text: "no, the   other one" }, sentBy: { id: OTHER, handle: "+12085550123" } };
  assert.equal(
    describeParent(theirs, PARENT, SELF),
    `[replying to +12085550123's message at 2026-12-11 03:12 UTC (${PARENT}): "no, the other one"]`,
  );
  // b's own message, which is what someone swiping a reply at b usually quotes.
  const ours = { createdAt: "2026-12-11T03:12:45.000Z", content: { type: "text", text: "the deploy is live" }, sentBy: { id: SELF } };
  assert.equal(describeParent(ours, PARENT, SELF), `[replying to b's message at 2026-12-11 03:12 UTC (${PARENT}): "the deploy is live"]`);
});

test("a parent b can't read still leaves the id, and a long one is clipped", () => {
  assert.equal(describeParent(undefined, PARENT, SELF), `[replying to a message (${PARENT})]`);
  // No timestamp, no sender: still a usable line.
  assert.equal(describeParent({ content: { type: "attachment" } }, PARENT, SELF), `[replying to a message (${PARENT})]`);
  assert.equal(describeParent({ createdAt: "not a time" }, PARENT, SELF), `[replying to a message (${PARENT})]`);
  const long = describeParent({ content: { type: "text", text: "x".repeat(500) } }, PARENT, SELF);
  assert.match(long, /x{240}…"\]$/);
  assert.equal(long.includes("x".repeat(241)), false);
});

test("one GET to Photon reads the message being replied to", async () => {
  answer = () => ({ status: 200, body: { id: PARENT, createdAt: "2026-12-11T03:12:45.000Z", content: { type: "text", text: "that one" }, sentBy: { id: OTHER } } });
  asks.length = 0;
  const parent = await quotedMessage(PARENT);
  assert.equal(parent?.content && contentText(parent.content), "that one");
  assert.deepEqual(
    asks.map((ask) => [ask.method, ask.url, ask.version]),
    [["GET", `/v1/projects/${process.env.PHOTON_PROJECT_ID}/messages/${PARENT}`, "2026-07-01"]],
  );
  assert.match(asks[0]!.auth ?? "", /^Bearer /);
  // A sender Photon names by id alone is still not b.
  assert.equal(await replyContext(PARENT, SELF), `[replying to their message at 2026-12-11 03:12 UTC (${PARENT}): "that one"]`);
});

test("a parent Photon can't return, or an id that isn't one, leaves the id and asks nothing", async () => {
  answer = () => ({ status: 404, body: { error: { code: "MESSAGE_NOT_FOUND" } } });
  assert.equal(await quotedMessage(PARENT), undefined);
  assert.equal(describeParent(await quotedMessage(PARENT), PARENT, SELF), `[replying to a message (${PARENT})]`);
  const asked = seen;
  assert.equal(await quotedMessage("wamid.HBgMNTU1"), undefined);
  assert.equal(seen, asked, "a non-Photon id must not cost a request");
});

test("the lookup gives up rather than holding up the turn", async () => {
  hang = true;
  const started = Date.now();
  try {
    assert.equal(await quotedMessage(PARENT), undefined);
    const took = Date.now() - started;
    assert.ok(took >= 2_000 && took < 4_500, `gave up after ${took}ms`);
  } finally {
    hang = false;
  }
});

test("quoting back sends the new message with the parent's id on it", async () => {
  answer = () => ({ status: 201, body: { id: PARENT, content: { type: "text", text: "this one" } } });
  asks.length = 0;
  const sent = await sendQuoted({ spaceId: "pho_spc_01k2m3n4p5q6r7s8t9v0w1x2y", senderId: SELF, parentId: PARENT, text: "no, *this* one" });
  assert.equal(sent.id, PARENT);
  assert.deepEqual(asks.map((ask) => [ask.method, ask.url]), [["POST", `/v1/projects/${process.env.PHOTON_PROJECT_ID}/messages`]]);
  assert.deepEqual(asks[0]!.body, {
    spaceId: "pho_spc_01k2m3n4p5q6r7s8t9v0w1x2y",
    senderId: SELF,
    content: { type: "text", format: "markdown", text: "no, *this* one" },
    parentMessageId: PARENT,
  });
});

test("only WhatsApp and iMessage can be quoted, and only with a real message id", () => {
  assert.equal(replyToProblem("whatsapp", PARENT), undefined);
  assert.equal(replyToProblem("imessage", PARENT), undefined);
  assert.equal(replyToProblem("whatsapp", ""), undefined);
  assert.match(replyToProblem("slack", PARENT) ?? "", /WhatsApp and iMessage only/);
  assert.match(replyToProblem("sms", PARENT) ?? "", /WhatsApp and iMessage only/);
  assert.match(replyToProblem("whatsapp", "12345") ?? "", /isn't a Photon message id/);
  // Every refusal says nothing went out, so b never retells it as sent.
  for (const problem of [replyToProblem("slack", PARENT), replyToProblem("whatsapp", "12345")]) assert.match(problem ?? "", /Nothing was sent/);
});
