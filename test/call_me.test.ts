// call_me is the fast path for "call me": it has to ring his own phones without an approval tap,
// still gate a stranger's number, and return while the phone is ringing instead of waiting.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";

// owner.ts reads the owner's IDs when it loads.
process.env.B_OWNER_SLACK_ID = "U1";
const { default: callMe } = await import("../agent/tools/call_me.ts");
const { parseTarget } = await import("../agent/lib/pbx.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const owner: Auth = { authenticator: "slack", principalId: "U1", attributes: { role: "owner" } };
const guest: Auth = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const ctx = (auth: Auth) => ({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });

// The tool this file installs for a caller, or null.
async function resolve(dynamic: object, auth: Auth): Promise<any> {
  const fn = (dynamic as any)[Object.getOwnPropertySymbols(dynamic)[0]!];
  return fn(ctx(auth));
}

const requests: { method: string; url: string; auth?: string; body?: any }[] = [];
const server = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
  const sent = raw ? JSON.parse(raw) : {};
  const call = { call_id: "c1", target: sent.target, flow: sent.flow, created_at: "2026-12-10T00:00:00Z" };
  res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ ...call, state: "queued" }));
});

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.PBX_CALLS_URL = `http://127.0.0.1:${(server.address() as any).port}/`;
  process.env.PBX_CALLS_TOKEN = "secret";
});
after(() => server.close());

test("desk and mobile are the phones he means, and both are his", () => {
  assert.deepEqual(parseTarget("desk"), { type: "sccp", device: "SEP0C2724317F2E" });
  assert.deepEqual(parseTarget("mobile"), { type: "pstn", number: "+12089143391" });
  assert.deepEqual(parseTarget("my phone"), { type: "pstn", number: "+12089143391" });
});

test("the tool disappears without the PBX configured, and for guests", async () => {
  const url = process.env.PBX_CALLS_URL;
  delete process.env.PBX_CALLS_URL;
  assert.equal(await resolve(callMe, owner), null);
  process.env.PBX_CALLS_URL = url;
  assert.equal(await resolve(callMe, guest), null);
});

test("his own phones ring without an approval tap; a stranger's number still asks", async () => {
  const tool = await resolve(callMe, owner);
  const approval = (phone: string) =>
    tool.approval.request({ session: { auth: { current: owner } }, toolInput: { phone, timeout_s: 30 }, toolAnnotations: {} });
  for (const phone of ["", "desk", "mobile", "+1 208 914 3391"]) assert.equal(approval(phone), "not-applicable");
  assert.equal(approval("208 555 0199"), "user-approval");
  assert.equal(tool.approval.prompt({ input: { phone: "", timeout_s: 30 } }), "Call desk phone (SEP0C2724317F2E)?");
});

test("one request, b-voice, and it returns while the phone is still ringing", async () => {
  requests.length = 0;
  const tool = await resolve(callMe, owner);
  const started = await tool.execute({ phone: "", timeout_s: 30 }, ctx(owner));
  assert.deepEqual(started, { ringing: true, call_id: "c1", state: "queued", to: "desk phone (SEP0C2724317F2E)" });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    method: "POST",
    url: "/v1/calls",
    auth: "Bearer secret",
    body: {
      target: { type: "sccp", device: "SEP0C2724317F2E" },
      flow: "b-voice",
      timeout_s: 30,
      requested_by: { agent: "b", channel: "slack", user: "U1" },
    },
  });
  requests.length = 0;
  await tool.execute({ phone: "mobile", timeout_s: 20 }, ctx(owner));
  assert.deepEqual(requests[0]!.body.target, { type: "pstn", number: "+12089143391" });
});
