// Tests the owner-only :bug: reaction that files a Slack message as a bug report and DMs the owner
// the notice. No Postgres, no issue webhook: the claim and the filing are injected, and the Slack
// Web API is stubbed.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const OWNER = "U_OWNER";
process.env.B_OWNER_SLACK_ID = OWNER;

const { bugReactionTarget, dmNotice, handleBugReaction, reportDetails, reportTitle } = await import("../agent/lib/bug-reaction.ts");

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
    "conversations.open": { ok: true, channel: { id: "D_OWNER" } },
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

test("a title that fits is left byte for byte, including exactly at the cap", () => {
  assert.equal(reportTitle("the printer integration is on fire"), "the printer integration is on fire");
  // 80 characters is still "fits": the cap only bites past it.
  assert.equal(reportTitle("a".repeat(80)), "a".repeat(80));
  assert.equal(reportTitle(`  ${"b".repeat(78)}  `), "b".repeat(78));
  // A message of nothing but whitespace has no line to title, so it gets the fallback.
  assert.equal(reportTitle("   \n\t\n   "), "a Slack message with no text");
});

test("a long title cuts at a word boundary, not mid-word, with nothing dangling", () => {
  const said = "the tool i have updates the body but has no way to touch the edit history, and this is what it should say";
  const title = reportTitle(said);
  // The old cut gave "...edit history, and…": a stray comma and a conjunction pointing at nothing.
  assert.equal(title, "the tool i have updates the body but has no way to touch the edit history…");
  // The kept part is a real prefix, and the cut landed on a space in the original.
  const kept = title.slice(0, -1);
  assert.ok(said.startsWith(kept));
  assert.ok(/[\s,;:\-]/.test(said.charAt(kept.length)), JSON.stringify(said.charAt(kept.length)));
  assert.equal(/[,;:\-]\s*$/.test(kept), false);
  assert.equal(/\s(and|but|or|the|a|to|of|with|that|which)$/i.test(kept), false);
  // No space crept in before the ellipsis.
  assert.equal(/\s…$/.test(title), false);
});

test("a cut that leaves a chain of dangling bits is stripped back to a whole phrase", () => {
  // "..., and" in the source, plus a stray ellipsis the cut could double up on.
  assert.equal(
    reportTitle("the tool i have updates the body but has no way to touch the edit history, and... this is what it should say"),
    "the tool i have updates the body but has no way to touch the edit history…",
  );
  const chained = reportTitle("so the thing is, and but or the a to of with that which, then it goes on for a while longer here");
  assert.equal(chained, "so the thing is, and but or the a to of with that which, then it goes…");
  assert.equal(chained.replace(/…$/, "").endsWith("which"), false);
});

test("no title is over 80 characters, ends in exactly one ellipsis, or stops on a dangling word", () => {
  const long = [
    "the printer integration is on fire and everything else is broken too please look at it now",
    "so the thing is, and but or the a to of with that which, then it goes on for a while longer here",
    "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen",
    `prefix ${"word ".repeat(40)}`,
    "i have: a thing; then another, and yet another one that runs on well past the cap for sure",
  ];
  for (const text of long) {
    const title = reportTitle(text);
    const kept = title.slice(0, -1);
    assert.ok(title.length <= 80, `${title.length} characters is over the cap: ${title}`);
    assert.ok(title.endsWith("…"), `no ellipsis: ${title}`);
    assert.equal(title.includes(" …"), false, `space before the ellipsis: ${title}`);
    assert.equal(kept.endsWith("…"), false, `doubled ellipsis: ${title}`);
    assert.equal(/[,;:\-]\s*$/.test(kept), false, `dangling punctuation: ${title}`);
    assert.equal(/\s(and|but|or|the|a|to|of|with|that|which)$/i.test(kept), false, `dangling word: ${title}`);
    assert.ok(text.startsWith(kept), `not a prefix of the message: ${title}`);
  }
});

test("a single word longer than the cap is the one allowed mid-word cut", () => {
  const url = `https://example.com/${"a".repeat(200)}`;
  assert.equal(reportTitle(url), `${url.slice(0, 79)}…`);
  assert.equal(reportTitle("x".repeat(200)), `${"x".repeat(79)}…`);
  // A hash pasted with nothing else on the line keeps its 80-character ceiling.
  assert.equal(reportTitle(`#${"9".repeat(120)}`).length, 80);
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

test("the DM notice is the report id, one line, and the link, and nothing else", () => {
  const notice = dmNotice({
    reportId: "r_abc123",
    channelId: "C123",
    ts: "1796933117.245189",
    text: `the printer integration is on fire\n${"more detail ".repeat(30)}`,
    permalink: "https://hc.slack.com/archives/C123/p1796933117245189",
  });
  const lines = notice.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /r_abc123/);
  assert.match(lines[1]!, /the printer integration is on fire/);
  assert.match(lines[1]!, /<#C123>/);
  assert.equal(lines[2], "https://hc.slack.com/archives/C123/p1796933117245189");
  // A long line is cut, so the DM never grows into a wall of text.
  assert.ok(lines[1]!.length < 140);
  // A message with no text still says where it was, and a missing permalink is stated, not hidden.
  const empty = dmNotice({ reportId: "r_x", channelId: "C9", ts: "1.2", text: "" });
  assert.match(empty, /a message in <#C9>/);
  assert.match(empty, /no permalink \(channel C9, ts 1\.2\)/);
});

test("the DM snippet cuts on a word too, so the notice and the title read the same way", () => {
  const said = "the tool i have updates the body but has no way to touch the edit history, and this is what it should say";
  const notice = dmNotice({ reportId: "r_x", channelId: "C9", ts: "1.2", text: said });
  const line = notice.split("\n")[1]!;
  // Under 120 the whole line survives, exactly as it did before.
  assert.equal(line, `"${said}" in <#C9>`);

  const longer = `${said} ${"and then some more detail that keeps going ".repeat(6)}`;
  const snippet = dmNotice({ reportId: "r_x", channelId: "C9", ts: "1.2", text: longer }).split("\n")[1]!;
  const cut = snippet.slice(1, snippet.lastIndexOf('"'));
  assert.ok(cut.length <= 120, `${cut.length} is over the snippet cap`);
  assert.ok(cut.endsWith("…"));
  assert.equal(/\s…$/.test(cut), false);
  assert.equal(/[,;:\-]\s*…$/.test(cut), false);
  assert.equal(/\s(and|but|or|the|a|to|of|with|that|which)\s*…$/i.test(cut), false, cut);
  assert.ok(longer.startsWith(cut.slice(0, -1)));
});

test("the owner's :bug: files one report and DMs it to the owner, not the thread", async () => {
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

  // One DM, opened to the owner and posted to that DM's channel: no thread reply at all.
  const opened = calls.filter((c) => c.op === "conversations.open");
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.body.users, OWNER);
  const posted = calls.filter((c) => c.op === "chat.postMessage");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.body.channel, "D_OWNER");
  assert.equal(posted[0]!.body.thread_ts, undefined);
  const notice = String(posted[0]!.body.text);
  assert.match(notice, /r_abc123/);
  assert.match(notice, /https:\/\/hc\.slack\.com\/archives\/C123\/p1796933117245189/);
  assert.match(notice, /the printer integration is on fire/);
  assert.equal(calls.some((c) => c.op === "chat.postMessage" && c.body.channel === "C123"), false);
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
  // No second DM either: the DM sits inside the same claim guard as the filing.
  assert.equal(calls.filter((c) => c.op === "chat.postMessage").length, 0);
  assert.equal(calls.filter((c) => c.op === "conversations.open").length, 0);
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
  // A guest's :bug: never reaches the owner's DMs.
  assert.equal(calls.length, 0);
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

test("when the DM is refused the notice falls back to the thread line, logged not swallowed", async () => {
  responses["conversations.open"] = { ok: false, error: "missing_scope" };
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    const result = await handleBugReaction({
      event: reaction(),
      slack,
      file: (async () => "r_dmdown") as never,
      claim: async () => true,
      finish: async () => undefined,
    });
    assert.deepEqual(result, { status: "filed", reportId: "r_dmdown" });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]![0]), /r_dmdown/);
  const posted = calls.filter((c) => c.op === "chat.postMessage");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.body.channel, "C123");
  assert.equal(posted[0]!.body.thread_ts, "1796933117.245189");
  assert.equal(posted[0]!.body.text, "filed as r_dmdown");
});

test("when Slack refuses both the DM and the thread, the report still stands", async () => {
  responses["conversations.open"] = { ok: false, error: "channel_not_found" };
  responses["chat.postMessage"] = { ok: false, error: "channel_not_found" };
  const original = console.error;
  console.error = () => undefined;
  try {
    const result = await handleBugReaction({
      event: reaction(),
      slack,
      file: (async () => "r_quiet") as never,
      claim: async () => true,
      finish: async () => undefined,
    });
    assert.deepEqual(result, { status: "filed", reportId: "r_quiet" });
  } finally {
    console.error = original;
  }
});
