// A `channel: "current"` send with `to` "" from a Slack channel used to resolve to the sender
// and post as a DM, so the channel never saw the reply (2026-12-12, channel C0AP33D7EAK). The
// check is a pure helper, so these cases need no network and no session.
import assert from "node:assert/strict";
import { test } from "node:test";

const { channelSendProblem } = await import("../agent/lib/outbound.ts");

const CHANNEL = "C0AP33D7EAK";
const THREAD_ROOT = "1797118661.801869";
const SENDER = "U08R4KDL6UF";
const GUEST = "U05QJ4CF5QT";

const channelHere: { app: "slack"; threadId: string } = { app: "slack", threadId: `slack:${CHANNEL}:${THREAD_ROOT}` };
const dmDestination = { app: "slack" as const, threadId: "slack:D0CQMLNKJN9:", to: SENDER };

test("in a Slack channel, `to` \"\" resolving to a DM is refused and names both escapes", () => {
  const problem = channelSendProblem({ channel: "current", to: "", here: channelHere, destination: dmDestination });
  assert.ok(problem);
  // Bare ids in backticks, so the next call can copy them straight into `to`.
  assert.match(problem, new RegExp(`\`${CHANNEL}\``));
  assert.match(problem, new RegExp(`\`${SENDER}\``));
  assert.match(problem, /thread_ts/);
  assert.match(problem, /Nothing was sent\./);
  assert.doesNotMatch(problem, /—/);
  // Whitespace only counts as empty too.
  assert.ok(channelSendProblem({ channel: "current", to: "  ", here: channelHere, destination: dmDestination }));
});

test("an explicit user id in `to` still reaches a DM, even from a channel", () => {
  assert.equal(
    channelSendProblem({
      channel: "current",
      to: GUEST,
      here: channelHere,
      destination: { app: "slack", threadId: "slack:D0CQMLNKJN9:", to: GUEST },
    }),
    null,
  );
});

test("an explicit channel id in `to` still posts in the channel", () => {
  assert.equal(
    channelSendProblem({
      channel: "current",
      to: CHANNEL,
      here: channelHere,
      destination: { app: "slack", threadId: `slack:${CHANNEL}:`, to: CHANNEL },
    }),
    null,
  );
});

test("in a DM, the same-thread case is left to the existing \"that's this conversation\" guard", () => {
  const dmHere: { app: "slack"; threadId: string } = { app: "slack", threadId: dmDestination.threadId };
  assert.equal(channelSendProblem({ channel: "current", to: "", here: dmHere, destination: dmDestination }), null);
});

test("a cross-app send with `to` \"\" is untouched, because b named the app", () => {
  assert.equal(
    channelSendProblem({
      channel: "whatsapp",
      to: "",
      here: channelHere,
      destination: { app: "whatsapp", threadId: "+12085550123", to: "+12085550123" },
    }),
    null,
  );
});

test("no conversation, or a non-Slack one, is untouched", () => {
  assert.equal(channelSendProblem({ channel: "current", to: "", here: null, destination: dmDestination }), null);
  assert.equal(
    channelSendProblem({
      channel: "current",
      to: "",
      here: { app: "whatsapp", threadId: "+12085550123" },
      destination: { app: "whatsapp", threadId: "+12085550123", to: "+12085550123" },
    }),
    null,
  );
});
