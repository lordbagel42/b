// Files on WhatsApp and iMessage: a photo b sends goes up as a real attachment, so it arrives as a
// photo, and a channel that won't take it gets a hosted link instead. No network: Photon is a local
// server that answers the same three routes.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

const SPACE = "pho_spc_01k2m3n4p5q6r7s8t9v0w1x2y";
const AGENT = "pho_usr_01k2m3n4p5q6r7s8t9v0w1x2y";
const OTHER_AGENT = "pho_usr_0bbbbbbbbbbbbbbbbbbbbbbbbb";
const ATTACHMENT = "pho_att_01k2m3n4p5q6r7s8t9v0w1x2y";
const MESSAGE = "pho_msg_01k2m3n4p5q6r7s8t9v0w1x2y";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

type Ask = { method: string; path: string; contentType: string; idempotency: string; raw: Buffer; text: string };

const asks: Ask[] = [];
// Who each line belongs to, and what the stub answers on each route. Tests set these per call.
const platforms: Record<string, string> = { [AGENT]: "imessage", [OTHER_AGENT]: "telegram" };
let upload: (ask: Ask) => { status: number; body: unknown } = () => ({ status: 201, body: { id: ATTACHMENT } });
let send: (ask: Ask) => { status: number; body: unknown } = () => ({ status: 202, body: { id: MESSAGE } });

const server = createServer(async (req: IncomingMessage, res) => {
  const says: Buffer[] = [];
  for await (const chunk of req) says.push(chunk as Buffer);
  const raw = Buffer.concat(says);
  const ask: Ask = {
    method: req.method ?? "",
    path: (req.url ?? "").replace(/^\/v1\/projects\/[^/]+/, ""),
    contentType: String(req.headers["content-type"] ?? ""),
    idempotency: String(req.headers["idempotency-key"] ?? ""),
    raw,
    text: raw.toString("latin1"),
  };
  asks.push(ask);
  const user = /^\/users\/(.+)$/.exec(ask.path);
  const answer = user
    ? { status: 200, body: { id: user[1], platform: platforms[user[1] ?? ""] ?? "imessage" } }
    : ask.path === "/attachments"
      ? upload(ask)
      : send(ask);
  res
    .writeHead(answer.status, { "content-type": answer.status < 400 ? "application/json" : "application/problem+json" })
    .end(JSON.stringify(answer.body));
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

beforeEach(() => {
  asks.length = 0;
  upload = () => ({ status: 201, body: { id: ATTACHMENT } });
  send = () => ({ status: 202, body: { id: MESSAGE } });
});

const { deliverFiles, mediaType } = await import("../agent/lib/photon/photon-files.ts");
const { postPhoton } = await import("../agent/lib/outbound.ts");

// What a chat's own text send does here: record the call in the same order as Photon's requests, so a
// test can see the files went first.
function textSender() {
  const sent: { markdown: string; replyTo: string }[] = [];
  const sendText = async (markdown: string, replyTo: string) => {
    sent.push({ markdown, replyTo });
    asks.push({ method: "TEXT", path: "/text", contentType: "", idempotency: "", raw: Buffer.alloc(0), text: markdown });
    return { id: MESSAGE };
  };
  return { sent, sendText };
}

const messages = () => asks.filter((ask) => ask.path === "/messages" && ask.contentType === "application/json");
const content = (ask: Ask) => JSON.parse(ask.text) as { spaceId: string; senderId: string; content: Record<string, unknown> };

test("a photo goes up to Photon and on as a real attachment, before the text", async () => {
  const { sent, sendText } = textSender();
  const result = await postPhoton(`photon:${SPACE}:${AGENT}:direct`, "here you go", [{ data: PNG, filename: "x.png" }], "", sendText);

  assert.deepEqual(result, { messageId: MESSAGE, linked: false });
  assert.deepEqual(
    asks.map((ask) => ask.path),
    [`/users/${AGENT}`, "/attachments", "/messages", "/text"],
    "the file goes before the text, so a failed file can't leave the text alone",
  );

  // Photon takes exactly two parts: the description, then the file's own bytes, as multipart/related.
  const attachment = asks[1]!;
  const boundary = /^multipart\/related; boundary=(.+)$/.exec(attachment.contentType)?.[1] ?? "";
  assert.ok(boundary, `expected a multipart/related upload, got ${attachment.contentType}`);
  assert.ok(attachment.idempotency, "an upload carries an idempotency key");
  assert.ok(
    attachment.text.includes(
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n{"contentType":"image/png","sizeBytes":${PNG.byteLength},"filename":"x.png"}`,
    ),
    "the first part describes the file: its type, size and name",
  );
  assert.ok(attachment.text.includes(`--${boundary}\r\nContent-Type: image/png\r\n\r\n`), "the second part is the file itself");
  assert.ok(attachment.raw.includes(PNG), "the bytes are the file, not a re-encoded copy");

  assert.deepEqual(content(messages()[0]!), {
    spaceId: SPACE,
    senderId: AGENT,
    content: { type: "attachment", attachmentId: ATTACHMENT },
  });
  assert.deepEqual(sent, [{ markdown: "here you go", replyTo: "" }], "the text is the text, with no link added");
});

test("several files go up separately and arrive as one group", async () => {
  const ids = ["pho_att_01k2m3n4p5q6r7s8t9v0w1x2z", "pho_att_01k2m3n4p5q6r7s8t9v0w1x2w"];
  let uploaded = 0;
  upload = () => ({ status: 201, body: { id: ids[uploaded++] } });

  const { sent, sendText } = textSender();
  await postPhoton(
    `photon:${SPACE}:${AGENT}:direct`,
    "",
    [
      { data: PNG, filename: "x.png" },
      { data: PNG, filename: "y.png" },
    ],
    "",
    sendText,
  );

  assert.equal(asks.filter((ask) => ask.path === "/attachments").length, 2);
  assert.deepEqual(content(messages()[0]!).content, {
    type: "group",
    parts: [
      { type: "attachment", attachmentId: ids[0] },
      { type: "attachment", attachmentId: ids[1] },
    ],
  });
  assert.deepEqual(sent, [], "no text was given, so none is sent");
  // Nothing follows the files, so the typing bubble they went under is stopped.
  assert.deepEqual(content(asks.at(-1)!).content, { type: "typing", active: false });
});

test("a channel that refuses the upload gets the hosted link, and the text still goes", async () => {
  upload = () => ({ status: 400, body: { code: "UNSUPPORTED_CONTENT", status: 400, title: "Unsupported Content" } });
  const hosted: string[] = [];
  const delivery = await deliverFiles(SPACE, AGENT, [{ data: PNG, filename: "x.png" }], {
    platform: "imessage",
    host: async (_bytes, name) => {
      hosted.push(name);
      return `https://b.raygen.dev/eve/v1/f/abc/${name}`;
    },
  });

  assert.deepEqual(hosted, ["x.png"], "the refused file is hosted instead");
  assert.equal(delivery.linked, true);
  assert.equal(delivery.markdown, "x.png: https://b.raygen.dev/eve/v1/f/abc/x.png");
  assert.deepEqual(messages(), [], "no attachment message is sent for a file Photon wouldn't take");
});

test("a channel that takes the upload but refuses the attachment message gets links, and is remembered", async () => {
  send = () => ({ status: 400, body: { code: "UNSUPPORTED_CONTENT", status: 400, title: "Unsupported Content" } });
  const hosted: string[] = [];
  const host = async (_bytes: Buffer, name: string) => {
    hosted.push(name);
    return `https://b.raygen.dev/eve/v1/f/link/${name}`;
  };

  // The upload is fine and the message isn't, which is how WhatsApp answers a media send.
  const first = await deliverFiles(
    SPACE,
    OTHER_AGENT,
    [
      { data: PNG, filename: "x.png" },
      { data: PNG, filename: "y.png" },
    ],
    { platform: "whatsapp", host },
  );
  assert.equal(first.linked, true);
  assert.equal(first.markdown, "x.png: https://b.raygen.dev/eve/v1/f/link/x.png\ny.png: https://b.raygen.dev/eve/v1/f/link/y.png");
  assert.equal(asks.filter((ask) => ask.path === "/attachments").length, 2, "both files were tried once");

  // The refusal is remembered, so the next file on that platform skips a doomed upload.
  asks.length = 0;
  hosted.length = 0;
  const second = await deliverFiles(SPACE, OTHER_AGENT, [{ data: PNG, filename: "z.png" }], { platform: "whatsapp", host });
  assert.deepEqual(
    asks.map((ask) => ask.path),
    [],
    "nothing is uploaded for a platform already known to refuse media",
  );
  assert.equal(second.markdown, "z.png: https://b.raygen.dev/eve/v1/f/link/z.png");
});

test("a file nobody can take is dropped instead of breaking the message", async () => {
  upload = () => ({ status: 500, body: { code: "INTERNAL_ERROR", status: 500, title: "Internal Server Error" } });
  const delivery = await deliverFiles(SPACE, AGENT, [{ data: PNG, filename: "x.png" }], {
    platform: "imessage",
    host: async () => {
      throw new Error("Postgres is down");
    },
  });

  assert.deepEqual(delivery, { markdown: "", linked: false }, "a file nobody can take leaves no broken line behind");
});

test("the type comes from the bytes when the name says nothing", () => {
  assert.equal(mediaType(PNG, "photo"), "image/png");
  assert.equal(mediaType(Buffer.from("%PDF-1.7"), "scan"), "application/pdf");
  assert.equal(mediaType(Buffer.from("hello"), "notes.txt"), "text/plain");
  assert.equal(mediaType(Buffer.from([0x00, 0x01]), "thing"), "application/octet-stream");
});

test("text with no files costs no extra request and stays quoted", async () => {
  const { sent, sendText } = textSender();
  const result = await postPhoton(`photon:${SPACE}:${AGENT}:direct`, "on it", [], "pho_msg_parent", sendText);

  assert.deepEqual(result, { messageId: MESSAGE, linked: false });
  assert.deepEqual(
    asks.map((ask) => ask.path),
    ["/text"],
    "a plain text message asks Photon nothing",
  );
  assert.deepEqual(sent, [{ markdown: "on it", replyTo: "pho_msg_parent" }]);
});
