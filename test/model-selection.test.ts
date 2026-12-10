// Runs b's pure model-selection logic: ultrafast is the default for every
// conversation, the most recent `ultrafast` tool call opts in or out
// (`on: false` is the only opt-out), a fallback demotion lasts five minutes, and
// background workers always stay on DeepSeek. The clock is injected, so no
// waiting. Demotion clearing is exercised with real message arrays, mirroring
// the agent.ts wiring: only an `ultrafast(on: true)` in the current turn clears.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEMOTION_MS,
  clearDemotion,
  demoteSession,
  getDemotionExpiry,
  rootSessionId,
  selectUltrafast,
  ultrafastSwitch,
} from "../agent/lib/model-selection.ts";

test("no switch -> ultrafast; guest-shaped call (no owner field at all) -> ultrafast", () => {
  assert.equal(selectUltrafast({}), true);
  assert.equal(selectUltrafast({ lastUltrafastOn: undefined, now: 0 }), true);
  // There is no owner input any more: a bare call with only a switch is the
  // guest shape, and it defaults (and switches on) exactly like any other.
  assert.equal(selectUltrafast({ lastUltrafastOn: true }), true);
});

test("last switch on:false -> deepseek", () => {
  assert.equal(selectUltrafast({ lastUltrafastOn: false }), false);
});

test("on:false then on:true -> ultrafast", () => {
  // agent.ts reads the most recent ultrafast call with .at(-1); mirror that here.
  const switches: boolean[] = [false, true];
  assert.equal(selectUltrafast({ lastUltrafastOn: switches.at(-1), now: 0 }), true);
  assert.equal(selectUltrafast({ lastUltrafastOn: [true, false].at(-1), now: 0 }), false);
});

test("demotion applies until it expires", () => {
  // Even with the last switch on:true, an unexpired demotion wins: clearing happens
  // only via a same-turn on:true (see the message-array test below), not here.
  assert.equal(selectUltrafast({ demotedUntil: 10_000, now: 9_999 }), false);
  assert.equal(selectUltrafast({ lastUltrafastOn: true, demotedUntil: 10_000, now: 9_999 }), false);
  // Expired at the boundary (injected clock), ultrafast is back.
  assert.equal(selectUltrafast({ demotedUntil: 10_000, now: 10_000 }), true);
  assert.equal(selectUltrafast({ demotedUntil: 10_000, now: 10_001 }), true);
});

test("worker -> deepseek, even with an on:true switch", () => {
  assert.equal(selectUltrafast({ via: "worker" }), false);
  assert.equal(selectUltrafast({ via: "worker", lastUltrafastOn: true, now: 0 }), false);
});

test("demotion map: demote, expire, and clear", () => {
  demoteSession("sel-root-1", 1_000);
  assert.equal(getDemotionExpiry("sel-root-1", 1_000), 1_000 + DEMOTION_MS);
  assert.equal(getDemotionExpiry("sel-root-1", 1_000 + DEMOTION_MS - 1), 1_000 + DEMOTION_MS);
  // Expired at the boundary, and pruned on read.
  assert.equal(getDemotionExpiry("sel-root-1", 1_000 + DEMOTION_MS), undefined);
  assert.equal(getDemotionExpiry("sel-root-1", 1_000), undefined);

  demoteSession("sel-root-2", 0);
  clearDemotion("sel-root-2");
  assert.equal(getDemotionExpiry("sel-root-2", 0), undefined);
  assert.equal(getDemotionExpiry(undefined, 0), undefined);
  assert.equal(getDemotionExpiry("sel-never-demoted", 0), undefined);
});

test("rootSessionId: root keys on itself, delegated keys on its root", () => {
  assert.equal(rootSessionId({ id: "root-1" }), "root-1");
  assert.equal(rootSessionId({ id: "child-1", parent: { rootSessionId: "root-1" } }), "root-1");
  assert.equal(rootSessionId(undefined), undefined);
});

// --- Demotion clearing from message arrays (mirrors the agent.ts wiring) ---

const userMessage = (text: string) => ({ role: "user" as const, content: text });
const assistantUltrafast = (on: boolean) => ({
  role: "assistant" as const,
  content: [{ type: "tool-call" as const, toolName: "ultrafast", input: { on } }],
});
const toolResult = () => ({
  role: "tool" as const,
  content: [{ type: "tool-result" as const, toolName: "ultrafast", output: { ok: true } }],
});
const assistantText = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] });

// The same steps agent.ts takes per step: read the switch state, clear the demotion
// only when told to, then select.
function selectForMessages(messages: Parameters<typeof ultrafastSwitch>[0], rootId: string, now: number) {
  const { lastUltrafastOn, clearsDemotion } = ultrafastSwitch(messages);
  if (clearsDemotion) clearDemotion(rootId);
  return {
    lastUltrafastOn,
    clearsDemotion,
    ultrafast: selectUltrafast({
      lastUltrafastOn,
      demotedUntil: getDemotionExpiry(rootId, now),
      now,
    }),
  };
}

test("ultrafast(on:true) in the current turn clears a demotion", () => {
  const rootId = "sel-turn-on-1";
  demoteSession(rootId, 1_000);
  const result = selectForMessages([userMessage("faster please"), assistantUltrafast(true)], rootId, 1_000);
  assert.equal(result.clearsDemotion, true);
  assert.equal(result.lastUltrafastOn, true);
  assert.equal(getDemotionExpiry(rootId, 1_000), undefined);
  assert.equal(result.ultrafast, true);
});

test("ultrafast(on:true) from an earlier turn does NOT clear a demotion", () => {
  const rootId = "sel-turn-on-2";
  demoteSession(rootId, 1_000);
  // The on:true is in the previous turn; the current turn has a new user message
  // and no ultrafast call yet.
  const messages = [
    userMessage("faster please"),
    assistantUltrafast(true),
    toolResult(),
    assistantText("done"),
    userMessage("and again"),
  ];
  const result = selectForMessages(messages, rootId, 1_000);
  assert.equal(result.lastUltrafastOn, true);
  assert.equal(result.clearsDemotion, false);
  // The demotion sticks for later steps until it expires or a same-turn
  // on:true clears it.
  assert.equal(getDemotionExpiry(rootId, 1_000), 1_000 + DEMOTION_MS);
  assert.equal(result.ultrafast, false);
});

test("ultrafast(on:true) earlier, on:false in the current turn: no clear", () => {
  const rootId = "sel-turn-on-3";
  demoteSession(rootId, 1_000);
  const result = selectForMessages(
    [userMessage("faster"), assistantUltrafast(true), userMessage("actually stop"), assistantUltrafast(false)],
    rootId,
    1_000,
  );
  assert.equal(result.lastUltrafastOn, false);
  assert.equal(result.clearsDemotion, false);
  assert.equal(getDemotionExpiry(rootId, 1_000), 1_000 + DEMOTION_MS);
  assert.equal(result.ultrafast, false);
});

test("no ultrafast call yet in the current turn clears nothing; a same-turn on:true after an earlier on:false does", () => {
  assert.deepEqual(ultrafastSwitch([userMessage("hi"), assistantText("hello")]), {
    lastUltrafastOn: undefined,
    clearsDemotion: false,
  });
  const rootId = "sel-turn-on-4";
  demoteSession(rootId, 1_000);
  const result = selectForMessages(
    [userMessage("stop"), assistantUltrafast(false), userMessage("faster again"), assistantUltrafast(true)],
    rootId,
    1_000,
  );
  assert.equal(result.clearsDemotion, true);
  assert.equal(result.lastUltrafastOn, true);
  assert.equal(result.ultrafast, true);
});
