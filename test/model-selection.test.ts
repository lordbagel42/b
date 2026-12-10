// Runs b's pure model-selection logic: ultrafast is the owner's default (never a
// guest's — it bills his Fireworks account), the most recent `ultrafast` tool call
// opts in or out, a fallback demotion lasts five minutes and applies to the owner
// too, and background workers always stay on DeepSeek. The clock is injected, so
// no waiting. Demotion clearing is exercised with real message arrays, mirroring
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

test("owner with no switch -> ultrafast; non-owner with no switch -> deepseek", () => {
  assert.equal(selectUltrafast({ owner: true }), true);
  assert.equal(selectUltrafast({ owner: true, lastUltrafastOn: undefined, now: 0 }), true);
  assert.equal(selectUltrafast({ owner: false }), false);
  // Owner absent fails closed to DeepSeek.
  assert.equal(selectUltrafast({}), false);
  assert.equal(selectUltrafast({ lastUltrafastOn: undefined, now: 0 }), false);
});

test("last switch on:false -> deepseek (owner)", () => {
  assert.equal(selectUltrafast({ owner: true, lastUltrafastOn: false }), false);
});

test("on:false then on:true -> ultrafast (owner)", () => {
  // agent.ts reads the most recent ultrafast call with .at(-1); mirror that here.
  const switches: boolean[] = [false, true];
  assert.equal(selectUltrafast({ owner: true, lastUltrafastOn: switches.at(-1), now: 0 }), true);
  assert.equal(selectUltrafast({ owner: true, lastUltrafastOn: [true, false].at(-1), now: 0 }), false);
});

test("non-owner stays on deepseek after ultrafast(on:true)", () => {
  // Belt and braces: the tool itself is owner-gated, but selection must not honour
  // an on:true switch for a guest either.
  assert.equal(selectUltrafast({ owner: false, lastUltrafastOn: true }), false);
  assert.equal(selectUltrafast({ owner: false, lastUltrafastOn: true, demotedUntil: 10_000, now: 0 }), false);
});

test("demotion applies to the owner until it expires", () => {
  // Even with the last switch on:true, an unexpired demotion wins: clearing happens
  // only via a same-turn on:true (see the message-array test below), not here.
  assert.equal(selectUltrafast({ owner: true, demotedUntil: 10_000, now: 9_999 }), false);
  assert.equal(selectUltrafast({ owner: true, lastUltrafastOn: true, demotedUntil: 10_000, now: 9_999 }), false);
  // Expired at the boundary (injected clock), the owner is back on ultrafast.
  assert.equal(selectUltrafast({ owner: true, demotedUntil: 10_000, now: 10_000 }), true);
  assert.equal(selectUltrafast({ owner: true, demotedUntil: 10_000, now: 10_001 }), true);
});

test("worker -> deepseek, even for the owner with an on:true switch", () => {
  assert.equal(selectUltrafast({ via: "worker", owner: true }), false);
  assert.equal(selectUltrafast({ via: "worker", owner: true, lastUltrafastOn: true, now: 0 }), false);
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
      owner: true,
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
  // The demotion sticks for the owner's steps until it expires or a same-turn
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
