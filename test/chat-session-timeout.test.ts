import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SESSION_TIMEOUT_MS, directChatDeadline } from "../node_modules/eve/dist/src/execution/session/timeout.js";
import { createSessionTimeoutControl } from "../node_modules/eve/dist/src/execution/session/timeout-control.js";

const hour = 3_600_000;
const direct = { thread: { id: "photon:space:agent:direct" } };
const dm = { channelId: "D123", threadTs: null, replyThreadTs: null, codeChannel: true };
function context(channelName: string, state: object, authenticator = "slack-webhook") {
  return { "eve.channelDelivery": { channelName }, "eve.channel": { state }, "eve.auth": { authenticator } };
}

test("only personal Photon chats and top-level Slack DMs get the cap", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: hour });
  for (const ctx of [context("whatsapp", direct, "whatsapp"), context("whatsapp", direct, "imessage"), context("slack", dm)]) {
    assert.equal(directChatDeadline(ctx), 25 * hour);
    assert.equal(directChatDeadline({ ...ctx, "eve.parentSession": "parent" }), undefined);
  }
  for (const ctx of [
    context("whatsapp", direct, "email"), context("workers", dm), context("whatsapp", {}, "whatsapp"),
    context("whatsapp", { thread: { id: "photon:space:agent:group" } }, "imessage"),
    context("slack", { ...dm, threadTs: "1.0" }), context("slack", { ...dm, replyThreadTs: "1.0" }),
    context("slack", { ...dm, channelId: "C123" }), context("slack", { ...dm, channelId: "G123" }),
  ]) assert.equal(directChatDeadline(ctx), undefined);
});

test("Eve's parked timer resets at turn end, but not past the original cap after handoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const base = { sessionId: "session", timeoutMs: DEFAULT_SESSION_TIMEOUT_MS };
  assert.equal(createSessionTimeoutControl(base).getDeadline().getTime(), 30 * 24 * hour);
  const options = { ...base, absoluteDeadline: directChatDeadline(context("slack", dm)) };
  const timer = createSessionTimeoutControl(options);
  assert.equal(timer.getDeadline().getTime(), 3 * hour);
  t.mock.timers.tick(3 * hour - 1);
  timer.recordActivity();
  assert.equal(timer.getDeadline().getTime(), 6 * hour - 1);
  t.mock.timers.tick(3 * hour);
  assert.equal(await timer.handleTimerElapsed(), "expired");

  t.mock.timers.setTime(22 * hour);
  const successor = createSessionTimeoutControl(options);
  assert.equal(successor.getDeadline().getTime(), 24 * hour);
  t.mock.timers.tick(2 * hour - 1);
  successor.recordActivity();
  assert.equal(successor.getDeadline().getTime(), 24 * hour);
  t.mock.timers.tick(1);
  assert.equal(await successor.handleTimerElapsed(), "expired");
  t.mock.timers.tick(hour);
  successor.recordActivity();
  assert.equal(await successor.handleTimerElapsed(), "expired");
});
