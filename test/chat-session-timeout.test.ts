import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

// The handoff that reboots a session is eve's own code, not this repo's, so the fallback is checked by running the
// shipped startSuccessor body from the patched dist with stubs for the workflow steps around it.
const eveEntry = new URL("../node_modules/eve/dist/src/execution/session/entry.js", import.meta.url);
type Successor = { session: { absoluteDeadline?: number; sessionTimeoutControl: { getDeadline(): Date } } };

function eveStartSuccessor() {
  const source = readFileSync(eveEntry, "utf8");
  const signature = "async function startSuccessor(e,t,n){";
  const from = source.indexOf(signature);
  const to = source.indexOf("}workflowEntry.workflowId=", from);
  assert.ok(from > 0 && to > from, "the installed eve has no handoff to boot a successor from; is the eve patch applied?");
  const deps = {
    createSessionTimeoutControl,
    directChatDeadline,
    sessionAnchorToken: () => "anchor",
    signalSessionAnchorStep: () => {},
    storedProjection: () => ({ view: { session: { status: "parked" } } }),
  };
  const make = new Function(
    "deps",
    `let{createSessionTimeoutControl,directChatDeadline,sessionAnchorToken,signalSessionAnchorStep,storedProjection}=deps;return function(e,t,n){${source.slice(from + signature.length, to)}}`,
  );
  return make(deps) as (e: object, t: object, n: object) => Successor;
}

function checkpointWith(extra: object = {}) {
  return {
    admittedDeliveryKeys: [],
    capabilities: {},
    history: [],
    retention: {},
    sessionState: { snapshot: { session: { state: {} } } },
    sessionTimeoutMs: DEFAULT_SESSION_TIMEOUT_MS,
    ...extra,
  };
}

test("a direct chat that predates the cap picks one up at its next handoff, and a capped checkpoint keeps its clock", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: hour });
  const startSuccessor = eveStartSuccessor();
  const direct = context("slack", dm);
  const handoff = (serializedContext: object, checkpoint: object) => startSuccessor({ sessionId: "s1" }, {}, { checkpoint, serializedContext });

  const adopted = handoff(direct, checkpointWith());
  assert.equal(adopted.session.absoluteDeadline, 25 * hour);
  assert.equal(adopted.session.sessionTimeoutControl.getDeadline().getTime(), 4 * hour);

  const kept = handoff(direct, checkpointWith({ absoluteDeadline: 20 * hour }));
  assert.equal(kept.session.absoluteDeadline, 20 * hour);
  assert.equal(kept.session.sessionTimeoutControl.getDeadline().getTime(), 4 * hour);

  const parked = handoff(context("slack", { ...dm, channelId: "C123" }), checkpointWith());
  assert.equal(parked.session.absoluteDeadline, undefined);
  assert.equal(parked.session.sessionTimeoutControl.getDeadline().getTime(), hour + 30 * 24 * hour);
});
