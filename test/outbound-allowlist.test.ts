// Who b may message outside the conversation it's in: the owner, themselves, or someone the owner
// put on B_OUTBOUND_ALLOWLIST. No network, no database: the allowlist is read from env per call.
import assert from "node:assert/strict";
import { test } from "node:test";

const { allowlisted, mayMessage, outboundAllowlist } = await import("../agent/lib/outbound.ts");
const { normalizeHandle } = await import("../agent/lib/handles.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const mahad = "+447869310002";
const guest: Auth = { authenticator: "slack", principalId: "U2", attributes: { role: "guest" } };
const onWhatsapp: Auth = { authenticator: "whatsapp", principalId: "+12085550123", attributes: { role: "guest" } };

function withAllowlist(raw: string | undefined, fn: () => void) {
  const before = process.env.B_OUTBOUND_ALLOWLIST;
  if (raw === undefined) delete process.env.B_OUTBOUND_ALLOWLIST;
  else process.env.B_OUTBOUND_ALLOWLIST = raw;
  try {
    fn();
  } finally {
    if (before === undefined) delete process.env.B_OUTBOUND_ALLOWLIST;
    else process.env.B_OUTBOUND_ALLOWLIST = before;
  }
}

test("an unset allowlist lets nobody through and says it is a permission problem", () => {
  withAllowlist(undefined, () => {
    assert.deepEqual(outboundAllowlist(), []);
    const decision = mayMessage(guest, "whatsapp", mahad);
    assert.equal(decision.ok, false);
    assert.match(decision.ok === false ? decision.error : "", /permission issue, not a missing chat/);
    // The owner's own diagnosis has to name the knob to turn.
    assert.match(decision.ok === false ? decision.error : "", /B_OUTBOUND_ALLOWLIST/);
  });
});

test("a listed handle is allowed on both Photon apps", () => {
  withAllowlist(mahad, () => {
    assert.equal(mayMessage(guest, "whatsapp", mahad).ok, true);
    assert.equal(mayMessage(guest, "imessage", mahad).ok, true);
  });
});

test("a handle that is not on the list is blocked", () => {
  withAllowlist("+12085550199", () => {
    const decision = mayMessage(guest, "whatsapp", mahad);
    assert.equal(decision.ok, false);
    assert.match(decision.ok === false ? decision.error : "", /not on b's outbound allowlist/);
  });
});

test("an app-qualified entry only allows that app", () => {
  withAllowlist("whatsapp:" + mahad, () => {
    assert.equal(allowlisted("whatsapp", mahad), true);
    assert.equal(allowlisted("imessage", mahad), false);
    assert.equal(mayMessage(guest, "imessage", mahad).ok, false);
  });
});

test("SMS and Slack are never reachable through the allowlist, however it is written", () => {
  withAllowlist(`sms:+12085550123 slack:U9 ${mahad}`, () => {
    // Entries naming an app the list doesn't cover are dropped, not read as bare handles.
    assert.deepEqual(outboundAllowlist(), [{ app: undefined, handle: mahad }]);
    assert.equal(allowlisted("sms", "+12085550123"), false);
    assert.equal(allowlisted("slack", "U9"), false);
    const sms = mayMessage(guest, "sms", "+12085550123");
    assert.equal(sms.ok, false);
    assert.match(sms.ok === false ? sms.error : "", /never covers SMS/);
    const slack = mayMessage(guest, "slack", "U9");
    assert.equal(slack.ok, false);
    assert.match(slack.ok === false ? slack.error : "", /Slack follows its own rules/);
  });
});

test("the person you are talking to is always reachable", () => {
  assert.equal(mayMessage(onWhatsapp, "whatsapp", "+12085550123").ok, true);
  assert.equal(mayMessage(guest, "slack", "U2").ok, true);
  withAllowlist("447869310002", () => {
    assert.equal(allowlisted("whatsapp", mahad), true);
  });
});

test("the list can be comma or space separated and tolerates blank entries", () => {
  withAllowlist(" +447869310002, ,+12085550199  ", () => {
    assert.deepEqual(
      outboundAllowlist().map((entry) => entry.handle),
      [mahad, "+12085550199"],
    );
  });
});

test("resolve blocks a guest before it ever looks for a chat, and never blocks the owner", async () => {
  const { resolve } = await import("../agent/lib/outbound.ts");
  const before = process.env.B_OUTBOUND_ALLOWLIST;
  delete process.env.B_OUTBOUND_ALLOWLIST;
  try {
    const blocked = await resolve(guest, "whatsapp", mahad);
    assert.ok("error" in blocked);
    assert.match(blocked.error, /permission issue/);
    // The owner taking the same call isn't a permission matter at all: it goes on to look for the
    // chat (there is no database here, so whatever comes back is about the chat, not the allowlist).
    const owner: Auth = { authenticator: "imessage", principalId: "+12085550123", attributes: { role: "owner" } };
    const allowed = await resolve(owner, "whatsapp", mahad).catch((error) => ({ error: String(error) }));
    assert.doesNotMatch((allowed as { error?: string }).error ?? "", /permission issue/);
  } finally {
    if (before !== undefined) process.env.B_OUTBOUND_ALLOWLIST = before;
  }
});

test("handles compare by number, not by spelling", () => {
  assert.equal(normalizeHandle("+44 7869 310002"), mahad);
  assert.equal(normalizeHandle("447869310002"), mahad);
  assert.equal(normalizeHandle(" +44 (7869) 310002 "), mahad);
  assert.equal(normalizeHandle("(208) 555-0123"), "+2085550123");
  // An Apple ID is a name: case and spaces only.
  assert.equal(normalizeHandle(" Raygen@Example.COM "), "raygen@example.com");
  // A handle Photon sends as its own user id isn't a number and stays itself.
  assert.equal(normalizeHandle("pho_usr_abc123"), "pho_usr_abc123");
  assert.equal(normalizeHandle("   "), "");
});
