// Who b may message outside the conversation it's in: the owner, themselves, or someone the owner
// put on B_OUTBOUND_ALLOWLIST. No network, no database: the allowlist is read from env per call.
import assert from "node:assert/strict";
import { test } from "node:test";

// The owner's handles, forced before the module under test loads so a guest's reach at them is
// testable anywhere, including a build machine where the real handles are already set.
process.env.B_OWNER_SLACK_ID = "U0OWNER";
process.env.B_OWNER_WHATSAPP = "+12085550100";
delete process.env.B_OWNER_SMS;
delete process.env.B_OWNER_IMESSAGE;

const { allowlisted, isOwnerHandle, maskHandle, mayMessage, outboundAllowlist } = await import("../agent/lib/outbound.ts");
const { normalizeHandle } = await import("../agent/lib/handles.ts");

type Auth = { authenticator: string; principalId: string; attributes: Record<string, unknown> };
const guestHandle = "+15550100001";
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
    const decision = mayMessage(guest, "whatsapp", guestHandle);
    assert.equal(decision.ok, false);
    assert.match(decision.ok === false ? decision.error : "", /permission issue, not a missing chat/);
    // The owner's own diagnosis has to name the knob to turn.
    assert.match(decision.ok === false ? decision.error : "", /B_OUTBOUND_ALLOWLIST/);
  });
});

test("a listed handle is allowed on both Photon apps", () => {
  withAllowlist(guestHandle, () => {
    assert.equal(mayMessage(guest, "whatsapp", guestHandle).ok, true);
    assert.equal(mayMessage(guest, "imessage", guestHandle).ok, true);
  });
});

test("a handle that is not on the list is blocked", () => {
  withAllowlist("+12085550199", () => {
    const decision = mayMessage(guest, "whatsapp", guestHandle);
    assert.equal(decision.ok, false);
    assert.match(decision.ok === false ? decision.error : "", /not on b's outbound allowlist/);
  });
});

test("an app-qualified entry only allows that app", () => {
  withAllowlist("whatsapp:" + guestHandle, () => {
    assert.equal(allowlisted("whatsapp", guestHandle), true);
    assert.equal(allowlisted("imessage", guestHandle), false);
    assert.equal(mayMessage(guest, "imessage", guestHandle).ok, false);
  });
});

test("SMS and Slack are never reachable through the allowlist, however it is written", () => {
  withAllowlist(`sms:+12085550123 slack:U9 ${guestHandle}`, () => {
    // Entries naming an app the list doesn't cover are dropped, not read as bare handles.
    assert.deepEqual(outboundAllowlist(), [{ app: undefined, handle: guestHandle }]);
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
  withAllowlist("15550100001", () => {
    assert.equal(allowlisted("whatsapp", guestHandle), true);
  });
});

test("the list can be comma or space separated and tolerates blank entries", () => {
  withAllowlist(" +15550100001, ,+12085550199  ", () => {
    assert.deepEqual(
      outboundAllowlist().map((entry) => entry.handle),
      [guestHandle, "+12085550199"],
    );
  });
});

test("resolve blocks a guest before it ever looks for a chat, and never blocks the owner", async () => {
  const { resolve } = await import("../agent/lib/outbound.ts");
  const before = process.env.B_OUTBOUND_ALLOWLIST;
  delete process.env.B_OUTBOUND_ALLOWLIST;
  try {
    const blocked = await resolve(guest, "whatsapp", guestHandle);
    assert.ok("error" in blocked);
    assert.match(blocked.error, /^This is a permission issue/);
    // The refusal for a guest starts with "This is a permission issue"; the owner's outcome is
    // about the chat (a missing chat, a database error, or a chat), never that sentence.
    const owner: Auth = { authenticator: "imessage", principalId: "+12085550123", attributes: { role: "owner" } };
    const allowed = await resolve(owner, "whatsapp", guestHandle).catch((error) => ({ error: String(error) }));
    assert.doesNotMatch((allowed as { error?: string }).error ?? "", /^This is a permission issue/);
  } finally {
    if (before !== undefined) process.env.B_OUTBOUND_ALLOWLIST = before;
  }
});

test("handles compare by number, not by spelling", () => {
  assert.equal(normalizeHandle("+1 555 010 0001"), guestHandle);
  assert.equal(normalizeHandle("15550100001"), guestHandle);
  assert.equal(normalizeHandle(" +1 (555) 010-0001 "), guestHandle);
  assert.equal(normalizeHandle("(208) 555-0123"), "+2085550123");
  // An Apple ID is a name: case and spaces only.
  assert.equal(normalizeHandle(" Raygen@Example.COM "), "raygen@example.com");
  // A handle Photon sends as its own user id isn't a number and stays itself.
  assert.equal(normalizeHandle("pho_usr_abc123"), "pho_usr_abc123");
  assert.equal(normalizeHandle("   "), "");
});

test("maskHandle keeps only the last four digits of a phone handle", () => {
  assert.equal(maskHandle("+12085550142"), "…0142");
  assert.equal(maskHandle("(208) 555-0142"), "…0142");
  assert.equal(maskHandle("whatsapp"), "whatsapp");
  assert.equal(maskHandle("guest@example.com"), "guest@example.com");
  assert.equal(maskHandle("U08R4KDL6UF"), "U08R4KDL6UF");
});

// A refusal b may repeat out loud must never hand a stranger the real number: only the trailing
// four digits may survive from the original, never a run of six or more of its digits.
function assertMasked(error: string, original = "+12085550142") {
  assert.ok(error.includes("0142"), error);
  assert.equal(error.includes("2085550142"), false, error);
  assert.equal(error.includes("208"), false, error);
  assert.equal(error.includes("+12085550142"), false, error);
  const originalDigits = original.replace(/\D/g, "");
  for (const run of error.match(/\d+/g) ?? []) {
    if (run.length >= 6) assert.equal(originalDigits.includes(run), false, error);
  }
  const prefix = originalDigits.slice(0, -4);
  for (let length = 6; length <= prefix.length; length++) {
    for (let start = 0; start + length <= prefix.length; start++) {
      assert.equal(error.includes(prefix.slice(start, start + length)), false, error);
    }
  }
}

test("a guest's refusal masks the denied number on whatsapp and imessage", () => {
  withAllowlist(undefined, () => {
    for (const app of ["whatsapp", "imessage"] as const) {
      const decision = mayMessage({ principalId: "U0GUEST" }, app, "+12085550142");
      assert.equal(decision.ok, false);
      assertMasked(decision.ok === false ? decision.error : "");
    }
  });
});

test("a guest's SMS refusal masks the denied number", () => {
  withAllowlist(undefined, () => {
    const decision = mayMessage({ principalId: "U0GUEST" }, "sms", "+12085550142");
    assert.equal(decision.ok, false);
    assertMasked(decision.ok === false ? decision.error : "");
  });
});

test("resolve's E.164 refusal masks the number and uses the example number", async () => {
  const { resolve } = await import("../agent/lib/outbound.ts");
  const owner: Auth = { authenticator: "sms", principalId: "+12085550123", attributes: { role: "owner" } };
  const result = await resolve(owner, "sms", "2085550142");
  assert.ok("error" in result);
  assertMasked(result.error);
  assert.match(result.error, /like \+15550100001/);
});

test("masking changes no decision: allowlisted and self handles still pass", () => {
  withAllowlist("+12085550142", () => {
    assert.equal(mayMessage({ principalId: "U0GUEST" }, "whatsapp", "+12085550142").ok, true);
    assert.equal(mayMessage({ principalId: "U0GUEST" }, "imessage", "+12085550142").ok, true);
  });
  assert.equal(mayMessage({ principalId: "U0GUEST" }, "whatsapp", "U0GUEST").ok, true);
  assert.equal(mayMessage({ principalId: "+12085550142" }, "whatsapp", "+12085550142").ok, true);
});

test("b can always reach the owner, even from a guest's turn", () => {
  withAllowlist(undefined, () => {
    // Every app, and the handle spelled however it was typed.
    assert.equal(mayMessage(guest, "slack", "U0OWNER").ok, true);
    assert.equal(mayMessage(guest, "whatsapp", "+12085550100").ok, true);
    assert.equal(mayMessage(guest, "imessage", "+12085550100").ok, true);
    assert.equal(mayMessage(guest, "whatsapp", "+1 (208) 555-0100").ok, true);
    assert.equal(isOwnerHandle("slack", "U0OWNER"), true);
    assert.equal(isOwnerHandle("slack", "U0GUEST"), false);
    // And the door opens for nobody else: an unlisted stranger is still refused.
    assert.equal(mayMessage(guest, "whatsapp", guestHandle).ok, false);
  });
});

test("a refused guest is told b can still tell the owner", () => {
  withAllowlist(undefined, () => {
    const decision = mayMessage(guest, "whatsapp", "+12085550142");
    assert.equal(decision.ok, false);
    assert.match(decision.ok === false ? decision.error : "", /pass a message to its owner/);
  });
});
