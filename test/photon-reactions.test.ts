// The owner's 🐛 tapback on WhatsApp or iMessage: which reactions are a target, what the report says,
// and the filing path. No Postgres, no Photon, no issue webhook: every dependency is injected.
import assert from "node:assert/strict";
import { test } from "node:test";

// Set before the module loads, so the report is filed as the owner rather than a guest.
process.env.B_OWNER_WHATSAPP = "+12085550123";

const { bugReactionTarget, emojiName, handlePhotonBugReaction, isBugReaction, reactionDetails, reactionNotice, reactionTitle } = await import(
  "../agent/lib/photon/photon-reactions.ts"
);

// Photon's own shape: pho_msg_ and 26 characters of its alphabet.
const MESSAGE = "pho_msg_01k2m3n4p5q6r7s8t9v0w1x2y3";
const SPACE = "pho_spc_01k2m3n4p5q6r7s8t9v0w1x2y";
const AGENT = "pho_usr_01k2m3n4p5q6r7s8t9v0w1x2y";
const OWNER = "+12085550123";
const GUEST = "+12085550999";

const owner = (platform: string, handle: string) => platform === "whatsapp" && handle === OWNER;

const reaction = (over: Record<string, unknown> = {}) => ({
  added: true,
  emoji: "🐛",
  messageId: MESSAGE,
  handle: OWNER,
  platform: "whatsapp" as const,
  spaceId: SPACE,
  agentUserId: AGENT,
  ...over,
});

test("an emoji is read however the adapter spelled it", () => {
  assert.equal(emojiName("🐛"), "🐛");
  assert.equal(emojiName("{{emoji:bug}}"), "bug");
  assert.equal(emojiName(":Bug:"), "bug");
  assert.equal(isBugReaction("🐛"), true);
  assert.equal(isBugReaction("{{emoji:bug}}"), true);
  assert.equal(isBugReaction(":beetle:"), true);
  assert.equal(isBugReaction("🪲"), true);
  assert.equal(isBugReaction("👍"), false);
  assert.equal(isBugReaction("{{emoji:thumbs_up}}"), false);
  assert.equal(isBugReaction(""), false);
});

test("only the owner adding a 🐛 to a real message is a target", () => {
  assert.deepEqual(bugReactionTarget(reaction(), owner), { platform: "whatsapp", spaceId: SPACE, agentUserId: AGENT, messageId: MESSAGE, handle: OWNER });
  // Taking the reaction back files nothing.
  assert.equal(bugReactionTarget(reaction({ added: false }), owner), null);
  // A guest's 🐛 does nothing.
  assert.equal(bugReactionTarget(reaction({ handle: GUEST }), owner), null);
  // Any other emoji does nothing.
  assert.equal(bugReactionTarget(reaction({ emoji: "👍" }), owner), null);
  // Not a platform b runs on.
  assert.equal(bugReactionTarget(reaction({ platform: "sms" }), owner), null);
  // A message id Photon can't read back (a wamid, an iMessage GUID) is not one.
  assert.equal(bugReactionTarget(reaction({ messageId: "wamid.HBgMNTU1" }), owner), null);
  // Missing pieces of the event are ignored rather than throwing.
  for (const missing of [{ spaceId: undefined }, { agentUserId: undefined }, { handle: undefined }, { messageId: undefined }]) {
    assert.equal(bugReactionTarget(reaction(missing), owner), null);
  }
});

test("the report says what was said and where it was", () => {
  const target = bugReactionTarget(reaction(), owner)!;
  assert.equal(reactionTitle(target, { content: { type: "text", text: "the lights are flapping\nagain" } }), "the lights are flapping");
  assert.equal(reactionTitle(target, { content: { type: "voice", attachmentId: "pho_att_1" } }), "a whatsapp message with no text");
  const details = reactionDetails(target, { content: { type: "text", text: "the lights are flapping" }, createdAt: "2026-12-11T03:12:45.000Z" });
  assert.match(details, /raygen's 🐛 reaction on a whatsapp message/);
  assert.match(details, /the lights are flapping/);
  assert.match(details, new RegExp(`Message: ${MESSAGE}`));
  assert.match(details, new RegExp(`Space: ${SPACE}`));
  assert.match(details, /Sent: 2026-12-11T03:12:45.000Z/);
  // A message b can't read still files, with the placeholder.
  assert.match(reactionDetails(target, undefined), /no text: a voice note/);
  assert.equal(reactionNotice("r_abc123"), "🐛 filed as `r_abc123`");
});

type Call = { claim: string; finish: string; file?: Record<string, unknown>; notice?: string };

function harness(over: { fileThrows?: boolean; noticeThrows?: boolean; claimed?: boolean } = {}) {
  const calls: Call = { claim: "", finish: "" };
  let claims = 0;
  const deps = {
    claim: async (platform: string, messageId: string) => {
      calls.claim = `${platform}:${messageId}`;
      return over.claimed ?? true;
    },
    finish: async (platform: string, messageId: string, reportId: string | null) => {
      calls.finish = `${platform}:${messageId}:${reportId ?? "none"}`;
      claims += reportId ? 1 : 0;
    },
    file: async (report: Record<string, unknown>) => {
      calls.file = report;
      if (over.fileThrows) throw new Error("the webhook is down");
      return { id: "r_abc123", delivered: "b" as const };
    },
    read: async () => ({ content: { type: "text", text: "the printer is on fire" }, createdAt: "2026-12-11T03:12:45.000Z" }),
    notice: async (_target: unknown, text: string) => {
      calls.notice = text;
      if (over.noticeThrows) throw new Error("Photon refused the notice");
    },
  };
  return { calls, deps, filed: () => claims };
}

test("the owner's 🐛 files one report and says so in the chat", async () => {
  const { calls, deps } = harness();
  const result = await handlePhotonBugReaction({ event: reaction(), owner, ...deps });
  assert.deepEqual(result, { status: "filed", reportId: "r_abc123" });
  assert.equal(calls.claim, `whatsapp:${MESSAGE}`);
  assert.equal(calls.finish, `whatsapp:${MESSAGE}:r_abc123`);
  assert.equal(calls.file?.kind, "bug");
  assert.equal(calls.file?.title, "the printer is on fire");
  assert.equal(calls.file?.sessionId, null);
  assert.equal(calls.file?.idempotencyKey, `bug-reaction:whatsapp:${MESSAGE}`);
  // The report is filed as the owner, not as a guest.
  assert.deepEqual((calls.file?.auth as { attributes?: { role?: string } } | undefined)?.attributes, { role: "owner" });
  // The reacted-to message has no owner sender, so the report asks first, as on Slack.
  assert.equal(calls.file?.reactionFromOwner, false);
  assert.equal(calls.notice, "🐛 filed as `r_abc123`");
});

test("a second tapback on the same message files nothing more", async () => {
  const { calls, deps } = harness({ claimed: false });
  assert.deepEqual(await handlePhotonBugReaction({ event: reaction(), owner, ...deps }), { status: "duplicate" });
  assert.equal(calls.file, undefined);
  assert.equal(calls.notice, undefined);
});

test("a reaction that isn't the owner's 🐛 is ignored before it claims anything", async () => {
  const { calls, deps } = harness();
  const result = await handlePhotonBugReaction({ event: reaction({ handle: GUEST }), owner, ...deps });
  assert.equal(result.status, "ignored");
  assert.equal(calls.claim, "");
});

test("a filing that fails gives the claim back, so a later tapback can try again", async () => {
  const { calls, deps } = harness({ fileThrows: true });
  await assert.rejects(() => handlePhotonBugReaction({ event: reaction(), owner, ...deps }), /webhook is down/);
  assert.equal(calls.finish, `whatsapp:${MESSAGE}:none`);
  assert.equal(calls.notice, undefined);
});

test("a chat that refuses the notice still leaves the report filed", async () => {
  const { calls, deps } = harness({ noticeThrows: true });
  assert.deepEqual(await handlePhotonBugReaction({ event: reaction(), owner, ...deps }), { status: "filed", reportId: "r_abc123" });
  assert.equal(calls.finish, `whatsapp:${MESSAGE}:r_abc123`);
});
