// Runs b's call tools against a local mock of the PBX API contract.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";

// owner.ts reads the owner's IDs when it loads.
// The SMS and WhatsApp numbers are fictional 555-range owner fixtures below; the approval tests
// call the WhatsApp one. The iMessage handle is an email, not a number.
process.env.B_OWNER_SLACK_ID = "U1";
process.env.B_OWNER_SMS = "+12085550123";
process.env.B_OWNER_WHATSAPP = "+12085550142";
process.env.B_OWNER_IMESSAGE = "owner@example.com";
const { default: getCall } = await import("../agent/tools/get_call.ts");
const { default: hangUpCall } = await import("../agent/tools/hang_up_call.ts");
const { default: startCall } = await import("../agent/tools/start_call.ts");
const { parseTarget } = await import("../agent/lib/voice/pbx.ts");
const { isOwnerNumber } = await import("../agent/lib/owner.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const owner: Auth = { authenticator: "imessage", principalId: "+12085550123", attributes: { role: "owner" } };
const voice: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner", via: "voice" } };
const guest: Auth = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const ctx = (auth: Auth) => ({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });

// The tool each file installs for this caller, or null.
async function resolve(dynamic: object, auth: Auth): Promise<any> {
  const fn = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]!];
  return fn(ctx(auth));
}

const requests: { method: string; url: string; auth?: string; body?: any }[] = [];
let reply: { status: number; body: unknown } | null = null;
// Like the PBX: calls to anything but the desk phone need a one-time token from a 409.
const tokens = new Set<string>();
let dialOverride: string | null = null;
let rejectTokens = false;
let issued = "";
const server = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
  const call = { call_id: "c1", target: { type: "sccp", device: "SEP0C2724317F2E" }, flow: "ring", created_at: "2026-12-09T00:00:00Z" };
  const sent = raw ? JSON.parse(raw) : {};
  if (!reply && req.method === "POST" && sent.target.type === "pstn") {
    const token = sent.confirmation?.token;
    if (!token || rejectTokens || !tokens.delete(token)) {
      const fresh = `tok${tokens.size + requests.length}`;
      tokens.add(fresh);
      issued = fresh;
      res.writeHead(409, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: "needs_confirmation",
          dial: dialOverride ?? sent.target.number,
          confirmation_token: fresh,
          expires_at: "2026-12-09T00:05:00Z",
        }),
      );
      return;
    }
  }
  const { status, body } =
    reply ??
    (req.method === "POST"
      ? { status: 201, body: { ...call, state: "queued" } }
      : req.method === "DELETE"
        ? { status: 200, body: { ...call, state: "canceled" } }
        : req.url === "/v1/calls"
          ? { status: 200, body: { calls: [{ ...call, state: "completed" }] } }
          : { status: 200, body: { ...call, state: "ringing" } });
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
});

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.PBX_CALLS_URL = `http://127.0.0.1:${(server.address() as any).port}/`;
  process.env.PBX_CALLS_TOKEN = "secret";
});
after(() => server.close());

test("targets: aliases, US numbers, devices", () => {
  assert.deepEqual(parseTarget("my desk phone"), { type: "sccp", device: "SEP0C2724317F2E" });
  assert.deepEqual(parseTarget("(208) 555-0123"), { type: "pstn", number: "+12085550123" });
  assert.deepEqual(parseTarget("1 208 555 0123"), { type: "pstn", number: "+12085550123" });
  assert.deepEqual(parseTarget("+44 20 7123 4567"), { type: "pstn", number: "+442071234567" });
  assert.deepEqual(parseTarget("sep0c2724317f2e"), { type: "sccp", device: "SEP0C2724317F2E" });
  assert.ok("error" in parseTarget("555-0123"));
  // "Call me on my cell" is their own number, not a parsing error: the model shouldn't have to know the
  // digits, and on the speaker it fumbled for 80 seconds asking who to ring (2026-12-11).
  for (const spoken of ["me", "my cell", "my cell phone", "my phone", "my mobile", "my number", "the phone"])
    assert.deepEqual(parseTarget(spoken), { type: "pstn", number: "+12085550123" }, spoken);
  // The desk phone keeps its own meaning.
  assert.deepEqual(parseTarget("my desk phone"), { type: "sccp", device: "SEP0C2724317F2E" });
});

test("tools disappear without env vars or for guests", async () => {
  const url = process.env.PBX_CALLS_URL;
  delete process.env.PBX_CALLS_URL;
  for (const tool of [startCall, getCall, hangUpCall]) assert.equal(await resolve(tool, owner), null);
  process.env.PBX_CALLS_URL = url;
  for (const tool of [startCall, getCall, hangUpCall]) assert.equal(await resolve(tool, guest), null);
});

test("a phone turn cannot cancel its own line by PBX ID even when it can look up calls", async () => {
  const phone = { ...voice, attributes: { ...voice.attributes, device: "phone" } };
  assert.ok(await resolve(getCall, phone));
  assert.equal(await resolve(hangUpCall, phone), null);
  assert.ok(await resolve(hangUpCall, { ...voice, attributes: { ...voice.attributes, device: "speaker" } }));
});

test("start_call runs directly for the owner and limits delegates to the owner's phones", async () => {
  const tool = await resolve(startCall, owner);
  const approval = (auth: Auth, input: Record<string, unknown> = {}) =>
    tool.approval.request({ session: { auth: { current: auth } }, toolInput: input });
  const slackOwner: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
  const speaker: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner", via: "voice", device: "speaker" } };
  const external = { to: "208-555-0199" };
  const event = { ...slackOwner, attributes: { role: "owner", via: "events" } };
  assert.equal(approval(owner, external), "not-applicable");
  assert.equal(approval(guest).type, "denied");
  assert.equal(approval(event, external).type, "denied");
  assert.equal(approval(event, { to: "208-555-0142" }), "not-applicable");
  assert.equal(approval({ authenticator: "sms", principalId: "+12085550123", attributes: { via: "sms" } }, external).type, "denied");
  assert.equal(approval(slackOwner, { to: "208-555-0142" }), "not-applicable");
  assert.equal(approval(slackOwner, { to: "+12085550142" }), "not-applicable");
  assert.equal(approval(slackOwner, { to: "desk phone" }), "not-applicable");
  assert.equal(approval(slackOwner, external), "not-applicable");
  assert.equal(approval(voice, { to: "208-555-0142" }), "not-applicable");
  assert.equal(approval(voice, external), "not-applicable");
  assert.equal(approval(speaker, { to: "208-555-0142" }), "not-applicable");
  assert.equal(approval(guest, { to: "208-555-0142" }).type, "denied");
  assert.equal(
    tool.approval.prompt({ input: { to: "desk phone", flow: "ring", timeout_s: 30 } }),
    "Call desk phone (ext 6738, SEP0C2724317F2E) (ring, rings up to 30s)?",
  );
});

test('"call me" needs no approval on the speaker either', async () => {
  const tool = await resolve(startCall, owner);
  const speaker: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner", via: "voice", device: "speaker" } };
  for (const to of ["me", "my cell", "cell phone"])
    assert.equal(tool.approval.request({ session: { auth: { current: speaker } }, toolInput: { to } }), "not-applicable", to);
});

test("isOwnerNumber: normalizes owner numbers and rejects everything else", () => {
  assert.equal(isOwnerNumber("2085550142"), true);
  assert.equal(isOwnerNumber("208-555-0142"), true);
  assert.equal(isOwnerNumber("(208) 555-0142"), true);
  assert.equal(isOwnerNumber("+12085550142"), true);
  assert.equal(isOwnerNumber("12085550142"), true);
  assert.equal(isOwnerNumber("+12085550123"), true);
  assert.equal(isOwnerNumber("208-555-0199"), false);
  assert.equal(isOwnerNumber("owner@example.com"), false);
  assert.equal(isOwnerNumber("nope"), false);
  assert.equal(isOwnerNumber(""), false);
});

test("start, check, list, and hang up a call", async () => {
  requests.length = 0;
  const started = await (await resolve(startCall, owner)).execute({ to: "desk phone", flow: "ring", timeout_s: 30 }, ctx(owner));
  assert.deepEqual(started, { started: true, call_id: "c1", state: "queued", to: "desk phone (ext 6738, SEP0C2724317F2E)", flow: "ring" });
  assert.deepEqual(requests[0], {
    method: "POST",
    url: "/v1/calls",
    auth: "Bearer secret",
    body: {
      target: { type: "sccp", device: "SEP0C2724317F2E" },
      flow: "ring",
      timeout_s: 30,
      requested_by: { agent: "b", channel: "imessage", user: "+12085550123" },
    },
  });
  const get = await resolve(getCall, owner);
  assert.equal((await get.execute({ call_id: "c1" }, ctx(owner))).state, "ringing");
  assert.equal((await get.execute({ call_id: "" }, ctx(owner))).calls[0].state, "completed");
  assert.equal((await (await resolve(hangUpCall, owner)).execute({ call_id: "c1" }, ctx(owner))).state, "canceled");
  assert.deepEqual(
    requests.slice(1).map((r) => `${r.method} ${r.url}`),
    ["GET /v1/calls/c1", "GET /v1/calls", "DELETE /v1/calls/c1"],
  );
});

test("non-owner numbers: b answers the 409 with the server's token under its own name", async () => {
  requests.length = 0;
  const tool = await resolve(startCall, owner);
  // The model can't pass a token: the schema drops it.
  const input = tool.inputSchema.parse({ to: "208-555-0199", flow: "ring", timeout_s: 30, confirmation: { token: "forged" } });
  // The model may leave message out; "" means "just say hey".
  assert.equal(input.message, "");
  assert.equal("confirmation" in input, false);
  const started = await tool.execute(input, ctx(owner));
  assert.equal(started.started, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.body.confirmation, undefined);
  assert.deepEqual(requests[1]!.body, { ...requests[0]!.body, confirmation: { token: issued, confirmed_by: "b" } });
});

test("non-owner numbers: stop when the PBX would dial another number or rejects the token", async () => {
  const tool = await resolve(startCall, owner);
  requests.length = 0;
  dialOverride = "+19005550100";
  const wrong = await tool.execute({ to: "2085550199", flow: "ring", timeout_s: 30 }, ctx(owner));
  dialOverride = null;
  assert.equal(wrong.started, false);
  assert.match(wrong.error, /\+19005550100, which isn't the requested number/);
  assert.equal(requests.length, 1);
  requests.length = 0;
  rejectTokens = true;
  const stale = await tool.execute({ to: "2085550199", flow: "ring", timeout_s: 30 }, ctx(owner));
  rejectTokens = false;
  assert.equal(stale.started, false);
  assert.match(stale.error, /didn't accept the confirmation for \+12085550199/);
  assert.equal(requests.length, 2);
});

test("voice calls are tagged with the voice channel", async () => {
  requests.length = 0;
  await (await resolve(startCall, voice)).execute({ to: "2085550123", flow: "b-voice", timeout_s: 45 }, ctx(voice));
  assert.deepEqual(requests[0]!.body.requested_by, { agent: "b", channel: "voice", user: "U1" });
  assert.deepEqual(requests[0]!.body.target, { type: "pstn", number: "+12085550123" });
});

test("a call with no message says just hey", async () => {
  const tool = await resolve(startCall, owner);
  const input = tool.inputSchema.parse({ to: "desk phone", flow: "b-voice", timeout_s: 30 });
  assert.equal(input.message, "");
  requests.length = 0;
  const started = await tool.execute({ to: "desk phone", flow: "b-voice", timeout_s: 30 }, ctx(owner));
  assert.equal(started.started, true);
  assert.equal(requests.length, 1);
});

test("403 and 429 become clear messages", async () => {
  const tool = await resolve(startCall, owner);
  reply = { status: 403, body: { error: "target not allowlisted" } };
  assert.match((await tool.execute({ to: "+15555550100", flow: "ring", timeout_s: 30 }, ctx(owner))).error, /isn't on its allowlist/);
  reply = { status: 429, body: { error: "concurrency limit" } };
  const limited = await tool.execute({ to: "+15555550100", flow: "ring", timeout_s: 30 }, ctx(owner));
  assert.equal(limited.started, false);
  assert.match(limited.error, /at its limit for calls right now: concurrency limit/);
  reply = { status: 503, body: { error: "AMI unavailable" } };
  assert.match((await (await resolve(getCall, owner)).execute({ call_id: "c1" }, ctx(owner))).error, /can't reach Asterisk/);
  reply = null;
});
