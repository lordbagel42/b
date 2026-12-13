// Runs b's pure model-selection logic: ultrafast is the default for every
// conversation, the most recent `ultrafast` tool call opts in or out
// (`on: false` is the only opt-out), a fallback demotion lasts five minutes, a
// global `B_ULTRAFAST_OFF_UNTIL` kill switch can turn ultrafast off everywhere
// until a deadline, and background workers always stay on DeepSeek. The clock is injected, so no
// waiting. Demotion clearing is exercised with real message arrays, mirroring
// the agent.ts wiring: only an `ultrafast(on: true)` in the current turn clears.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEMOTION_MS,
  clearDemotion,
  clearUltrafastSwitchMemory,
  demoteSession,
  getDemotionExpiry,
  noteTtftTrip,
  parseUltrafastOffUntil,
  rememberedUltrafastOn,
  rememberUltrafastSwitch,
  rootSessionId,
  selectModel,
  selectUltrafast,
  ultrafastOffUntilFromEnv,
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

test("off-until: before the deadline -> deepseek, even with an on:true switch and no demotion", () => {
  const offUntil = 10_000;
  assert.deepEqual(selectModel({ offUntil, now: 9_999 }), { ultrafast: false, reason: "off-until" });
  assert.deepEqual(selectModel({ offUntil, lastUltrafastOn: true, now: 9_999 }), {
    ultrafast: false,
    reason: "off-until",
  });
  // The gate is checked before demotion and the per-conversation opt-out.
  assert.deepEqual(
    selectModel({ offUntil, lastUltrafastOn: false, demotedUntil: 20_000, now: 9_999 }),
    { ultrafast: false, reason: "off-until" },
  );
  assert.equal(selectUltrafast({ offUntil, lastUltrafastOn: true, now: 9_999 }), false);
  // Workers are already DeepSeek; the gate does not change their reason.
  assert.deepEqual(selectModel({ via: "worker", offUntil, now: 9_999 }), { ultrafast: false, reason: "worker" });
  assert.equal(selectUltrafast({ via: "worker", offUntil, now: 9_999 }), false);
});

test("off-until: exactly at and after the deadline -> ultrafast again, no deploy needed", () => {
  const offUntil = 10_000;
  assert.deepEqual(selectModel({ offUntil, now: 10_000 }), { ultrafast: true, reason: "default" });
  assert.equal(selectUltrafast({ offUntil, now: 10_001 }), true);
  // And the gates below it still work once the kill switch has expired.
  assert.deepEqual(selectModel({ offUntil, lastUltrafastOn: false, now: 10_000 }), {
    ultrafast: false,
    reason: "opt-out",
  });
  assert.deepEqual(selectModel({ offUntil, demotedUntil: 20_000, now: 10_000 }), {
    ultrafast: false,
    reason: "demotion",
  });
});

test("off-until unset or empty -> unchanged (ultrafast default)", () => {
  assert.equal(parseUltrafastOffUntil(undefined), undefined);
  assert.equal(parseUltrafastOffUntil(""), undefined);
  assert.equal(parseUltrafastOffUntil("  \t "), undefined);
  assert.equal(parseUltrafastOffUntil("not a timestamp at all"), undefined);
  assert.deepEqual(selectModel({ now: 0 }), { ultrafast: true, reason: "default" });
  assert.equal(selectUltrafast({ offUntil: parseUltrafastOffUntil(""), now: 0 }), true);
});

test("off-until parses ISO 8601 and epoch-ms strings to the same instant", () => {
  const iso = "2026-12-11T10:29:00Z";
  const epochMs = Date.parse(iso);
  assert.equal(parseUltrafastOffUntil(iso), epochMs);
  assert.equal(parseUltrafastOffUntil(String(epochMs)), epochMs);
  assert.equal(parseUltrafastOffUntil(`  ${iso}  `), epochMs);
  assert.equal(parseUltrafastOffUntil(` ${epochMs} `), epochMs);
});

test("off-until env helper: garbage warns once and behaves as if unset", () => {
  const previousEnv = process.env.B_ULTRAFAST_OFF_UNTIL;
  const previousWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  // A distinct garbage value, so the warn-once memory cannot have
  // already warned about it in this process.
  process.env.B_ULTRAFAST_OFF_UNTIL = "banana-not-a-date-b-ultrafast-off-until";
  try {
    assert.equal(ultrafastOffUntilFromEnv(), undefined);
    assert.equal(ultrafastOffUntilFromEnv(), undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /B_ULTRAFAST_OFF_UNTIL/);
    // Unchanged behaviour: no gate, so the default still applies.
    assert.equal(selectUltrafast({ offUntil: ultrafastOffUntilFromEnv(), now: 0 }), true);
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = previousWarn;
    if (previousEnv === undefined) delete process.env.B_ULTRAFAST_OFF_UNTIL;
    else process.env.B_ULTRAFAST_OFF_UNTIL = previousEnv;
  }
});

test("off-until env helper: unset and empty read as gate off, valid values parse afresh", () => {
  const previousEnv = process.env.B_ULTRAFAST_OFF_UNTIL;
  const previousWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    delete process.env.B_ULTRAFAST_OFF_UNTIL;
    assert.equal(ultrafastOffUntilFromEnv(), undefined);
    process.env.B_ULTRAFAST_OFF_UNTIL = "";
    assert.equal(ultrafastOffUntilFromEnv(), undefined);
    process.env.B_ULTRAFAST_OFF_UNTIL = "   ";
    assert.equal(ultrafastOffUntilFromEnv(), undefined);
    const iso = "2026-12-11T10:29:00Z";
    process.env.B_ULTRAFAST_OFF_UNTIL = iso;
    assert.equal(ultrafastOffUntilFromEnv(), Date.parse(iso));
    // A changed env value defeats any caching: the epoch form reads back afresh.
    process.env.B_ULTRAFAST_OFF_UNTIL = String(Date.parse(iso));
    assert.equal(ultrafastOffUntilFromEnv(), Date.parse(iso));
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = previousWarn;
    if (previousEnv === undefined) delete process.env.B_ULTRAFAST_OFF_UNTIL;
    else process.env.B_ULTRAFAST_OFF_UNTIL = previousEnv;
  }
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

// --- TTFT demotion: a lone stall does not pin, a second trip in the window does ---
// Mirrors the demotion decision in agent.ts's onFallback: an `error` fallback always
// demotes; a `ttft` fallback demotes only when noteTtftTrip says this is the second
// trip inside DEMOTION_MS. The clock is injected, so no waiting.

function fallbackDemote(reason: "error" | "ttft", rootId: string, now: number): void {
  if (reason === "error" || noteTtftTrip(rootId, now)) demoteSession(rootId, now);
}

test("first ttft trip does not demote the session", () => {
  const rootId = "sel-ttft-first";
  assert.equal(noteTtftTrip(rootId, 10_000), false);
  assert.equal(getDemotionExpiry(rootId, 10_000), undefined);
  // The mirrored agent.ts handler agrees: still no demotion after one trip.
  fallbackDemote("ttft", "sel-ttft-first-handler", 10_000);
  assert.equal(getDemotionExpiry("sel-ttft-first-handler", 10_000), undefined);
});

test("second ttft trip within the demotion window demotes", () => {
  const rootId = "sel-ttft-second";
  assert.equal(noteTtftTrip(rootId, 10_000), false);
  const secondAt = 10_000 + DEMOTION_MS - 1;
  assert.equal(noteTtftTrip(rootId, secondAt), true);
  assert.equal(getDemotionExpiry(rootId, secondAt), secondAt + DEMOTION_MS);

  // The same through the mirrored handler, on a fresh session.
  fallbackDemote("ttft", "sel-ttft-second-handler", 20_000);
  fallbackDemote("ttft", "sel-ttft-second-handler", 21_000);
  assert.equal(getDemotionExpiry("sel-ttft-second-handler", 21_000), 21_000 + DEMOTION_MS);
});

test("second ttft trip after the demotion window expires does not demote", () => {
  const rootId = "sel-ttft-expired";
  assert.equal(noteTtftTrip(rootId, 10_000), false);
  // Exactly at the boundary the first trip has expired, matching demotion expiry:
  // a trip this far apart starts a fresh pair rather than completing one.
  assert.equal(noteTtftTrip(rootId, 10_000 + DEMOTION_MS), false);
  assert.equal(getDemotionExpiry(rootId, 10_000 + DEMOTION_MS), undefined);
  // And that re-stamped trip pairs with the next one inside its own window.
  assert.equal(noteTtftTrip(rootId, 10_000 + DEMOTION_MS + 1_000), true);
});

test("error fallback demotes on the first fallback, every time", () => {
  fallbackDemote("error", "sel-error-first", 30_000);
  assert.equal(getDemotionExpiry("sel-error-first", 30_000), 30_000 + DEMOTION_MS);
});

test("clearDemotion resets the ttft trip counter, so the next trip is a first trip again", () => {
  const rootId = "sel-ttft-cleared";
  assert.equal(noteTtftTrip(rootId, 40_000), false);
  clearDemotion(rootId);
  // Without the reset this would be the second trip inside the window and demote.
  assert.equal(noteTtftTrip(rootId, 41_000), false);
  assert.equal(getDemotionExpiry(rootId, 41_000), undefined);
  // The pair still works after the clear: the next trip inside the window demotes.
  assert.equal(noteTtftTrip(rootId, 42_000), true);
  assert.equal(getDemotionExpiry(rootId, 42_000), 42_000 + DEMOTION_MS);
});

test("noteTtftTrip with no session id never demotes", () => {
  assert.equal(noteTtftTrip(undefined, 50_000), false);
  assert.equal(noteTtftTrip(undefined, 51_000), false);
  assert.equal(getDemotionExpiry(undefined, 51_000), undefined);
});

test("ttft trip memory is bounded: past 200 entries it clears wholesale", () => {
  assert.equal(noteTtftTrip("sel-ttft-bounded-0", 60_000), false);
  for (let i = 1; i <= 250; i += 1) noteTtftTrip(`sel-ttft-bounded-${i}`, 60_000);
  // The early session was forgotten in the wholesale clear, so its next trip is a
  // first trip again...
  assert.equal(noteTtftTrip("sel-ttft-bounded-0", 61_000), false);
  // ...while the most recent session is still remembered and pairs normally.
  assert.equal(noteTtftTrip("sel-ttft-bounded-250", 61_000), true);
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

// The same steps agent.ts takes per step: read the switch state, remember it when
// history has one (an `on: true` clears the memory), fall back to the remembered
// value when history has none (the post-compaction case), clear the demotion only
// when told to, then select.
function selectForMessages(messages: Parameters<typeof ultrafastSwitch>[0], rootId: string, now: number) {
  const { lastUltrafastOn: historyUltrafastOn, clearsDemotion } = ultrafastSwitch(messages);
  if (historyUltrafastOn !== undefined) rememberUltrafastSwitch(rootId, historyUltrafastOn);
  const lastUltrafastOn = historyUltrafastOn ?? rememberedUltrafastOn(rootId);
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

// --- Remembered switch across compaction (mirrors the agent.ts wiring) ---

test("opt-out seen, then history compacted so the call is gone: still deepseek", () => {
  const rootId = "sel-compacted-1";
  clearUltrafastSwitchMemory(rootId);
  const before = selectForMessages(
    [userMessage("slow down"), assistantUltrafast(false), toolResult()],
    rootId,
    1_000,
  );
  assert.equal(before.lastUltrafastOn, false);
  assert.equal(before.ultrafast, false);
  assert.equal(rememberedUltrafastOn(rootId), false);

  // Compaction replaced the older messages (including the ultrafast call) with a
  // summary, so history now has no switch at all.
  const compacted = [assistantText("[summary of earlier turns]"), userMessage("continue")];
  assert.deepEqual(ultrafastSwitch(compacted), { lastUltrafastOn: undefined, clearsDemotion: false });
  const after = selectForMessages(compacted, rootId, 1_000);
  assert.equal(after.lastUltrafastOn, false);
  assert.equal(after.ultrafast, false);
  clearUltrafastSwitchMemory(rootId);
});

test("opt-out seen, then on:true in a later turn: ultrafast, and the remembered value is cleared", () => {
  const rootId = "sel-compacted-2";
  clearUltrafastSwitchMemory(rootId);
  const optedOut = selectForMessages(
    [userMessage("slow down"), assistantUltrafast(false), toolResult()],
    rootId,
    1_000,
  );
  assert.equal(optedOut.lastUltrafastOn, false);
  assert.equal(optedOut.ultrafast, false);
  assert.equal(rememberedUltrafastOn(rootId), false);

  const backOn = selectForMessages(
    [
      userMessage("slow down"),
      assistantUltrafast(false),
      toolResult(),
      userMessage("faster again"),
      assistantUltrafast(true),
      toolResult(),
    ],
    rootId,
    1_000,
  );
  assert.equal(backOn.lastUltrafastOn, true);
  assert.equal(backOn.ultrafast, true);
  // on:true cleared the memory, so a later switch-less (e.g. compacted) history
  // stays on the ultrafast default rather than reviving the old opt-out.
  assert.equal(rememberedUltrafastOn(rootId), undefined);
  const switchLess = selectForMessages([assistantText("[summary]"), userMessage("continue")], rootId, 1_000);
  assert.equal(switchLess.lastUltrafastOn, undefined);
  assert.equal(switchLess.ultrafast, true);
  clearUltrafastSwitchMemory(rootId);
});

test("nothing in history and nothing remembered: ultrafast, unchanged default", () => {
  const rootId = "sel-compacted-3";
  clearUltrafastSwitchMemory(rootId);
  assert.equal(rememberedUltrafastOn(rootId), undefined);
  const result = selectForMessages([userMessage("hi"), assistantText("hello")], rootId, 1_000);
  assert.equal(result.lastUltrafastOn, undefined);
  assert.equal(result.ultrafast, true);
  // No root id remembers or recalls anything either.
  rememberUltrafastSwitch(undefined, false);
  assert.equal(rememberedUltrafastOn(undefined), undefined);
});

test("history that still contains on:false: identical to today's behavior", () => {
  const rootId = "sel-compacted-4";
  clearUltrafastSwitchMemory(rootId);
  const messages = [userMessage("slow down"), assistantUltrafast(false), toolResult(), assistantText("done")];
  const result = selectForMessages(messages, rootId, 1_000);
  assert.equal(result.lastUltrafastOn, false);
  assert.equal(result.ultrafast, false);
  assert.deepEqual(selectModel({ lastUltrafastOn: result.lastUltrafastOn, now: 1_000 }), {
    ultrafast: false,
    reason: "opt-out",
  });
  // Repeated steps over the same history stay on DeepSeek.
  assert.equal(selectForMessages(messages, rootId, 1_000).ultrafast, false);
  clearUltrafastSwitchMemory(rootId);
});
