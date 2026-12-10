// Runs b's pure model-selection logic: ultrafast is the default, the most recent
// `ultrafast` tool call opts in or out, a fallback demotion lasts five minutes, and
// background workers always stay on DeepSeek. The clock is injected, so no waiting.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEMOTION_MS,
  clearDemotion,
  demoteSession,
  getDemotionExpiry,
  rootSessionId,
  selectUltrafast,
} from "../agent/lib/model-selection.ts";

test("no switch -> ultrafast (the default)", () => {
  assert.equal(selectUltrafast({}), true);
  assert.equal(selectUltrafast({ lastUltrafastOn: undefined, now: 0 }), true);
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

test("demoted -> deepseek; explicit on:true overrides a demotion", () => {
  assert.equal(selectUltrafast({ demotedUntil: 10_000, now: 9_999 }), false);
  assert.equal(selectUltrafast({ lastUltrafastOn: true, demotedUntil: 10_000, now: 9_999 }), true);
});

test("demotion expired (injected clock) -> ultrafast again", () => {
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
