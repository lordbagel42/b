// Tests the owner-only :bug: reaction that files a Slack message as a bug report. No Postgres, no
// issue webhook: the claim and the filing are injected, and the Slack Web API is stubbed.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const OWNER = "U_OWNER";
process.env.B_OWNER_SLACK_ID = OWNER;

const { bugReactionTarget, handleBugReaction, reportDetails, reportTitle } = await import("../agent/lib/bug-reaction.ts");

type Call = { op: string; body: Record<string, unknown> };
let calls: Call[] = [];
let responses: Record<string, unknown> = {};

const slack = {
  async request(op: string, body: unknown) {
    calls.push({ op, body: (body ?? {}) as Record<string, unknown> });
    return responses[op] ?? { ok: false, error: "unknown_method" };
  },
};

// A reaction_added payload shaped like Slack's.
const reaction = (over: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
  type: "reaction_added",
  user: OWNER,
  reaction: "bug",
  item: { type: "message", channel: "C123", ts: "1796933117.245189", ...item },
  ...over,
});

const message = (over: Record<string, unknown> = {}) => ({
  ok: true,
  messages: [{ ts: "1796933117.245189", user: "U_GUEST", text: "the printer integration is on fire\nmore detail", ...over }],
});

beforeEach(() => {
  calls = [];
  responses = {
    "conversations.history": message(),
    "conversations.replies": message(),
    "users.info": { ok: true, user: { name: "sam", profile: { display_name: "sam" } } },
    "chat.getPermalink": { ok: true, permalink: "https://hc.slack.com/archives/C123/p1796933117245189" },
    "chat.postMessage": { ok: true, ts: "1796933117.900000" },
  };
});

test("only the owner reacting with :bug: on a message is a target", () => {
  assert.deepEqual(bugReactionTarget(reaction()), { channelId: "C123", ts: "1796933117.245189" });
  // A guest's :bug: does nothing.
  assert.equal(bugReactionTarget(reaction({ user: "U_GUEST" })), null);
  // Any other emoji does nothing.
  assert.equal(bugReactionTarget(reaction({ reaction: "eyes" })), null);
  // Removing the reaction does nothing, even from the owner.
  assert.equal(bugReactionTarget(reaction({ type: "reaction_removed" })), null);
  // Not on a message (a file comment, say).
  assert.equal(bugReactionTarget(reaction({}, { type: "file" })), null);
  // Missing bits of the payload are ignored rather than crashing.
  assert.equal(bugReactionTarget(reaction({}, { channel: undefined })), null);
  // With no owner configured, nobody is the owner.
  assert.equal(bugReactionTarget(reaction(), ""), null);
});

test("the title is the message's first line, trimmed to ~80 characters", () => {
  assert.equal(reportTitle("first line\nsecond line"), "first line");
  assert.equal(reportTitle("\n\n  spaced  \n"), "spaced");
  assert.equal(reportTitle(""), "a Slack message with no text");
  assert.equal(reportTitle("x".repeat(200)).length, 80);
  assert.equal(reportTitle("a".repeat(300)).endsWith("…"), true);
});

test("details carry the text, the author, the permalink, and the thread root", () => {
  const details = reportDetails({
    channelId: "C123",
    ts: "1.2",
    text: "the printer integration is on fire",
    authorId: "U_GUEST",
    authorName: "sam",
    permalink: "https://hc.slack.com/archives/C123/p12",
    threadTs: "1.0",
    threadRootText: "anyone else seeing this?\nsecond line",
  });
  assert.match(details, /raygen's :bug: reaction/);
  assert.match(details, /the printer integration is on fire/);
  assert.match(details, /sam <@U_GUEST>/);
  assert.match(details, /https:\/\/hc\.slack\.com\/archives\/C123\/p12/);
  assert.match(details, /Thread root: anyone else seeing this\?/);
  assert.match(details, /Message ts: 1\.2/);
});

test("the owner's :bug: files one report and acknowledges it in the thread", async () => {
  const filed: Record<string, unknown>[] = [];
  const claims: [string, string][] = [];
  const finished: (string | null)[] = [];
  const file = async (r: Record<string, unknown>) => {
    filed.push(r);
    return "r_abc123";
  };
  const result = await handleBugReaction({
    event: reaction(),
    slack,
    file: file as never,
    claim: async (channelId, ts) => (claims.push([channelId, ts]), true),
    finish: async (_c, _t, reportId) => {
      finished.push(reportId);
    },
  });

  assert.deepEqual(result, { status: "filed", reportId: "r_abc123" });
  assert.equal(filed.length, 1);
  assert.equal(filed[0]!.kind, "bug");
  assert.equal(filed[0]!.title, "the printer integration is on fire");
  assert.match(String(filed[0]!.details), /the printer integration is on fire/);
  assert.equal(filed[0]!.sessionId, null);
  assert.equal(filed[0]!.idempotencyKey, "bug-reaction:C123:1796933117.245189");
  assert.deepEqual(claims, [["C123", "1796933117.245189"]]);
  assert.deepEqual(finished, ["r_abc123"]);

  const posted = calls.filter((c) => c.op === "chat.postMessage");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.body.channel, "C123");
  assert.equal(posted[0]!.body.thread_ts, "1796933117.245189");
  assert.equal(posted[0]!.body.text, "filed as r_abc123");
});

test("a redelivered event, or a second :bug: on the same message, files nothing", async () => {
  let filed = 0;
  const deps = {
    event: reaction(),
    slack,
    file: (async () => {
      filed += 1;
      return "r_abc123";
    }) as never,
    claim: async () => false, // already claimed by the first delivery
  };
  assert.deepEqual(await handleBugReaction(deps), { status: "duplicate" });
  assert.equal(filed, 0);
  assert.equal(calls.filter((c) => c.op === "chat.postMessage").length, 0);
});

test("guests, other emoji, and removals never file", async () => {
  let filed = 0;
  let claimed = 0;
  const deps = (event: Record<string, unknown>) => ({
    event,
    slack,
    file: (async () => {
      filed += 1;
      return "r_x";
    }) as never,
    claim: async () => {
      claimed += 1;
      return true;
    },
  });
  for (const event of [
    reaction({ user: "U_GUEST" }),
    reaction({ reaction: "tada" }),
    reaction({ type: "reaction_removed" }),
  ]) {
    const result = await handleBugReaction(deps(event));
    assert.equal(result.status, "ignored");
  }
  assert.equal(filed, 0);
  assert.equal(claimed, 0);
});

test("when filing fails the claim is released so the message can be filed later", async () => {
  const finished: (string | null)[] = [];
  await assert.rejects(
    handleBugReaction({
      event: reaction(),
      slack,
      file: (async () => {
        throw new Error("Report failed: HTTP 500");
      }) as never,
      claim: async () => true,
      finish: async (_c, _t, reportId) => {
        finished.push(reportId);
      },
    }),
    /HTTP 500/,
  );
  assert.deepEqual(finished, [null]);
});

test("a thread reply reports the root it hangs off", async () => {
  responses["conversations.history"] = { ok: true, messages: [] }; // a reply is not in channel history
  responses["conversations.replies"] = {
    ok: true,
    messages: [{ ts: "1796933117.245189", user: "U_GUEST", text: "still broken", thread_ts: "1796933000.000100" }],
  };
  const roots: Record<string, unknown>[] = [];
  const slackWithRoot = {
    async request(op: string, body: unknown) {
      calls.push({ op, body: (body ?? {}) as Record<string, unknown> });
      if (op === "conversations.replies" && (body as { ts: string }).ts === "1796933000.000100") {
        roots.push(body as Record<string, unknown>);
        return { ok: true, messages: [{ ts: "1796933000.000100", user: "U_OWNER", text: "printer is down again" }] };
      }
      return responses[op] ?? { ok: false, error: "unknown_method" };
    },
  };
  let filed: Record<string, unknown> | undefined;
  const result = await handleBugReaction({
    event: reaction({}, { ts: "1796933117.245189" }),
    slack: slackWithRoot,
    file: (async (r: Record<string, unknown>) => {
      filed = r;
      return "r_thread";
    }) as never,
    claim: async () => true,
    finish: async () => undefined,
  });
  assert.deepEqual(result, { status: "filed", reportId: "r_thread" });
  assert.equal(roots.length, 1);
  assert.match(String(filed!.details), /Thread root: printer is down again/);
  assert.match(String(filed!.details), /Thread ts: 1796933000\.000100/);
});

test("a thread b can't post in stays silent but still files", async () => {
  responses["chat.postMessage"] = { ok: false, error: "channel_not_found" };
  const result = await handleBugReaction({
    event: reaction(),
    slack,
    file: (async () => "r_quiet") as never,
    claim: async () => true,
    finish: async () => undefined,
  });
  assert.deepEqual(result, { status: "filed", reportId: "r_quiet" });
});
