// Where an inbound message's parent comes from: Photon's event when it names one, and the store when
// it doesn't. No network: Photon here is a local server that answers what the test tells it to.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import type { PhotonMessage } from "@photon-ai/chat-adapter";

const MESSAGE = "pho_msg_01k2m3n4p5q6r7s8t9v0w1x2y3";
const PARENT = "pho_msg_0aaaaaaaaaaaaaaaaaaaaaaaaa";

const asks: { method: string; url: string }[] = [];
let stored: unknown = {};
// A request Photon never answers, to show the lookup gives up instead of holding up the turn.
let hang = false;

const server = createServer(async (req: IncomingMessage, res) => {
  asks.push({ method: req.method ?? "", url: req.url ?? "" });
  if (hang) return;
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(stored));
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // Set before the module loads, and to a server that is already up, so nothing here reads a real key.
  process.env.PHOTON_API_URL = `http://127.0.0.1:${port}`;
  process.env.PHOTON_PROJECT_ID = "pho_prj_01k2m3n4p5q6r7s8t9v0w1x2y";
  process.env.PHOTON_API_KEY = "pho_sk_test_key";
});

after(() => server.close());

const { parentOf, resetParentLookup } = await import("../agent/lib/photon/photon-parent.ts");

/** An inbound message as the adapter hands it to b: raw is Photon's own object, untouched. */
function inbound(parent: string | undefined) {
  return { id: MESSAGE, parentMessageId: parent, content: { type: "text" }, platform: "whatsapp" } as unknown as PhotonMessage;
}

test("a parent on the event is used as it is, with no call to the store", async () => {
  resetParentLookup();
  asks.length = 0;
  assert.equal(await parentOf(inbound(PARENT)), PARENT);
  assert.equal(asks.length, 0);
});

test("a message the event gave no parent for is looked up, and the store's parent is used", async () => {
  resetParentLookup();
  asks.length = 0;
  stored = { id: MESSAGE, parentMessageId: PARENT, content: { type: "text" } };
  assert.equal(await parentOf(inbound(undefined)), PARENT);
  assert.deepEqual(asks, [{ method: "GET", url: `/v1/projects/pho_prj_01k2m3n4p5q6r7s8t9v0w1x2y/messages/${MESSAGE}` }]);
});

test("a store that answers with a message spelling the parent as null gives nothing back", async () => {
  resetParentLookup();
  stored = { id: MESSAGE, parentMessageId: null, content: { type: "text" } };
  assert.equal(await parentOf(inbound(undefined)), undefined);
  assert.equal(await parentOf(inbound(undefined)), undefined);
});

test("a hanging store gives up within the budget instead of holding up the turn", async () => {
  resetParentLookup();
  hang = true;
  const started = Date.now();
  assert.equal(await parentOf(inbound(undefined)), undefined);
  const waited = Date.now() - started;
  hang = false;
  assert.ok(waited < 1_500, `the lookup waited ${waited}ms`);
});

test("after a run of messages with no parent, the lookup stops asking until the quiet period ends", async () => {
  resetParentLookup();
  asks.length = 0;
  stored = { id: MESSAGE, content: { type: "text" } };
  for (let each = 0; each < 3; each++) assert.equal(await parentOf(inbound(undefined)), undefined);
  assert.equal(asks.length, 3);
  // Quiet now: a message with no parent costs nothing until the period is over.
  assert.equal(await parentOf(inbound(undefined)), undefined);
  assert.equal(asks.length, 3);
  // A parent on the event still comes through, quiet or not.
  assert.equal(await parentOf(inbound(PARENT)), PARENT);
});
