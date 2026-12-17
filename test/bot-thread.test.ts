// Runs the bot-thread checks (agent/lib/slack/bot-thread.ts) against a stubbed Slack request function:
// b's id comes from the env var when set and from one cached auth.test otherwise, a thread b
// started or replied in is followed, and everything else is not. No network is touched.
//
// Order matters in one place: the auth.test result is cached for the life of the module, so the
// failure-and-retry test runs before any other test resolves an id through auth.test, and the
// later tests align their bot id with the one that test caches (or set the env var, which wins).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  botPostedInThread,
  botUserIdFor,
  configuredBotUserId,
  followsThread,
  rootPostedByBot,
  type SlackRequest,
} from "../agent/lib/slack/bot-thread.ts";
import type { SlackMessage } from "eve/channels/slack";

const BOT = "UBOT";
const HUMAN = "UHUMAN";
const originalEnv = process.env.B_SLACK_BOT_USER_ID;

function restoreEnv() {
  if (originalEnv === undefined) delete process.env.B_SLACK_BOT_USER_ID;
  else process.env.B_SLACK_BOT_USER_ID = originalEnv;
}

function stubRequest(handler: (op: string, body: unknown) => unknown) {
  const calls: { op: string; body: unknown }[] = [];
  const request: SlackRequest = async (op, body) => {
    calls.push({ op, body });
    return handler(op, body);
  };
  return { calls, request };
}

// A reply at ts 2.0 in the thread rooted at 1.0, with a raw event naming the root's author.
function message(overrides: Partial<SlackMessage> = {}): SlackMessage {
  return {
    text: "a reply",
    markdown: "a reply",
    ts: "2.0",
    threadTs: "1.0",
    channelId: "C123",
    teamId: undefined,
    author: undefined,
    attachments: [],
    raw: { parent_user_id: HUMAN, thread_ts: "1.0", ts: "2.0" },
    ...overrides,
  };
}

const byBot = () => message({ raw: { parent_user_id: BOT, thread_ts: "1.0", ts: "2.0" } });
const byHuman = () => message();

test("the env var is used when set, with no auth.test call", async () => {
  process.env.B_SLACK_BOT_USER_ID = "  UENV  ";
  try {
    assert.equal(configuredBotUserId(), "UENV");
    const { calls, request } = stubRequest(() => {
      throw new Error("no request expected");
    });
    assert.equal(await botUserIdFor(request), "UENV");
    assert.equal(calls.length, 0);

    process.env.B_SLACK_BOT_USER_ID = "   ";
    assert.equal(configuredBotUserId(), undefined);
    delete process.env.B_SLACK_BOT_USER_ID;
    assert.equal(configuredBotUserId(), undefined);
  } finally {
    restoreEnv();
  }
});

test("a failed auth.test yields undefined and is not followed, a later call retries, and the result is reused", async () => {
  delete process.env.B_SLACK_BOT_USER_ID;
  try {
    const failing = stubRequest(() => {
      throw new Error("auth.test down");
    });
    assert.equal(await botUserIdFor(failing.request), undefined);
    assert.equal(failing.calls.filter((c) => c.op === "auth.test").length, 1);
    // With no id resolved the thread reads as not followed, even when b posted its root, and the
    // lookup retries auth.test rather than settling for the earlier failure.
    assert.equal(await followsThread(failing.request, byBot()), false);
    assert.equal(failing.calls.filter((c) => c.op === "auth.test").length, 2);
    assert.ok(failing.calls.every((c) => c.op === "auth.test"));

    const working = stubRequest((op) => (op === "auth.test" ? { user_id: BOT } : { messages: [] }));
    assert.equal(await botUserIdFor(working.request), BOT);
    assert.equal(await botUserIdFor(working.request), BOT);
    assert.equal(working.calls.filter((c) => c.op === "auth.test").length, 1);
  } finally {
    restoreEnv();
  }
});

test("a thread whose root b posted is followed, and one whose root someone else posted is not", async () => {
  assert.equal(rootPostedByBot(byBot(), BOT), true);
  assert.equal(rootPostedByBot(byHuman(), BOT), false);
  // The root message itself is not a reply in its own thread.
  assert.equal(
    rootPostedByBot(message({ ts: "1.0", threadTs: "1.0", raw: { parent_user_id: BOT, thread_ts: "1.0", ts: "1.0" } }), BOT),
    false,
  );
  // The normalized threadTs/ts fields say the same when the raw event omits its own pair.
  assert.equal(rootPostedByBot(message({ raw: { parent_user_id: BOT } }), BOT), true);

  process.env.B_SLACK_BOT_USER_ID = BOT;
  try {
    const { calls, request } = stubRequest(() => {
      throw new Error("no request expected");
    });
    assert.equal(await followsThread(request, byBot()), true);
    assert.equal(calls.length, 0);
  } finally {
    restoreEnv();
  }
});

test("a thread whose root someone else posted is not followed when b never posted in it", async () => {
  process.env.B_SLACK_BOT_USER_ID = BOT;
  try {
    const { calls, request } = stubRequest(() => ({ messages: [{ user: HUMAN, ts: "1.0" }, { user: HUMAN, ts: "2.0" }] }));
    assert.equal(await followsThread(request, byHuman()), false);
    assert.deepEqual(calls, [{ op: "conversations.replies", body: { channel: "C123", ts: "1.0", limit: 200 } }]);
  } finally {
    restoreEnv();
  }
});

test("a message in a thread where b posted a reply is followed even though b didn't start it", async () => {
  process.env.B_SLACK_BOT_USER_ID = BOT;
  try {
    const { calls, request } = stubRequest(() => ({
      messages: [
        { user: HUMAN, ts: "1.0" },
        { user: BOT, ts: "1.5" },
        { user: HUMAN, ts: "2.0" },
      ],
    }));
    assert.equal(await followsThread(request, byHuman()), true);
    assert.deepEqual(calls, [{ op: "conversations.replies", body: { channel: "C123", ts: "1.0", limit: 200 } }]);
    assert.equal(await botPostedInThread(request, byHuman(), BOT), true);
  } finally {
    restoreEnv();
  }
});

test("a top-level message never triggers conversations.replies", async () => {
  process.env.B_SLACK_BOT_USER_ID = BOT;
  try {
    const topLevel = message({ ts: "1.0", threadTs: "1.0", raw: { ts: "1.0" } });
    const noThread = message({ ts: "1.0", threadTs: undefined as unknown as string, raw: { ts: "1.0" } });
    const { calls, request } = stubRequest(() => {
      throw new Error("no request expected");
    });
    assert.equal(await botPostedInThread(request, topLevel, BOT), false);
    assert.equal(await botPostedInThread(request, noThread, BOT), false);
    assert.equal(await followsThread(request, topLevel), false);
    assert.equal(calls.length, 0);
  } finally {
    restoreEnv();
  }
});

test("a thrown error or a bad payload from conversations.replies means not followed", async () => {
  process.env.B_SLACK_BOT_USER_ID = BOT;
  try {
    const throwing = stubRequest(() => {
      throw new Error("conversations.replies down");
    });
    assert.equal(await botPostedInThread(throwing.request, byHuman(), BOT), false);
    assert.equal(await followsThread(throwing.request, byHuman()), false);

    for (const payload of [{}, null, { messages: "nope" }, { messages: [{ bot_id: "B1" }] }]) {
      const stubbed = stubRequest(() => payload);
      assert.equal(await botPostedInThread(stubbed.request, byHuman(), BOT), false, JSON.stringify(payload));
    }
  } finally {
    restoreEnv();
  }
});
