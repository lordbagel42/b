// Which model a step starts on: ultrafast (Fireworks Nexus, behind the watchdog in
// model-fallback.ts) or plain DeepSeek. Ultrafast is the default for every conversation on
// every app. Background workers never get here: agent.ts returns DeepSeek for them first.
export const DEMOTION_MS = 5 * 60 * 1000;

export interface UltrafastDecisionInput {
  /** `on` from the most recent `ultrafast` tool call, or undefined when it was never called with a boolean. */
  lastUltrafastOn?: boolean;
  /** Epoch ms until which a fallback demotion lasts, if one is recorded. */
  demotedUntil?: number;
  /** Epoch ms until which the global kill switch keeps ultrafast off, if one is set. */
  offUntil?: number;
  /** Clock, injectable for tests. Defaults to Date.now(). */
  now?: number;
}

export type UltrafastReason = "off-until" | "demotion" | "opt-out" | "default";

export interface UltrafastDecision {
  ultrafast: boolean;
  reason: UltrafastReason;
}

// The decision, in order:
// 1. The global kill switch (`B_ULTRAFAST_OFF_UNTIL`, see ultrafastOffUntilFromEnv below) keeps
//    every conversation on DeepSeek strictly before its deadline, so at the deadline ultrafast
//    is back with no deploy. It beats an explicit `ultrafast(on: true)`, but it does not touch
//    the demotion map.
// 2. An unexpired demotion starts the step on DeepSeek (see demoteSession below).
// 3. `ultrafast(on: false)` keeps the conversation on DeepSeek: the per-conversation opt-out.
// 4. Otherwise ultrafast.
export function selectModel(input: UltrafastDecisionInput = {}): UltrafastDecision {
  const now = input.now ?? Date.now();
  if (input.offUntil !== undefined && input.offUntil > now) return { ultrafast: false, reason: "off-until" };
  if (input.demotedUntil !== undefined && input.demotedUntil > now) return { ultrafast: false, reason: "demotion" };
  if (input.lastUltrafastOn === false) return { ultrafast: false, reason: "opt-out" };
  return { ultrafast: true, reason: "default" };
}

// What one step of a conversation runs on, from its messages so far. agent.ts calls this on
// every step of every turn that is not an instant command or a background worker.
// - `decision`: selectModel's, fed from this conversation. The most recent `ultrafast` call
//   in the history is the switch; when compaction has dropped it, the remembered one stands in.
//   An `ultrafast(on: true)` in the current turn also clears a fallback demotion.
// - `offUntil`: the global kill switch's deadline, if one is set, for the model_select line.
// - `needsThought`: reasoning is off by default, because even the default effort spends a few
//   hundred reasoning tokens on a one-line chat reply. It turns on once the turn shows it needs
//   some: b called `think`, or the turn has grown into multi-step tool work (three calls).
export function decideUltrafast(
  rootId: string | undefined,
  messages: readonly MessageLike[],
): { decision: UltrafastDecision; offUntil: number | undefined; needsThought: boolean } {
  const turn = toolCalls(currentTurn(messages));
  const needsThought = turn.some((call) => call.toolName === "think") || turn.length >= 3;
  const { lastUltrafastOn: historyUltrafastOn, clearsDemotion } = ultrafastSwitch(messages);
  if (historyUltrafastOn !== undefined) rememberUltrafastSwitch(rootId, historyUltrafastOn);
  const lastUltrafastOn = historyUltrafastOn ?? rememberedUltrafastOn(rootId);
  if (clearsDemotion) clearDemotion(rootId);
  const offUntil = ultrafastOffUntilFromEnv();
  const decision = selectModel({ lastUltrafastOn, demotedUntil: getDemotionExpiry(rootId), offUntil });
  return { decision, offUntil, needsThought };
}

// Parse a `B_ULTRAFAST_OFF_UNTIL` value: an ISO 8601 timestamp or an integer epoch in
// milliseconds. Pure — no env read, no logging — and undefined for unset, empty,
// whitespace-only, or unparseable values, so a bad value can never break selection.
export function parseUltrafastOffUntil(raw: string | undefined): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (/^-?\d+$/.test(trimmed)) {
    const epochMs = Number(trimmed);
    return Number.isFinite(epochMs) ? epochMs : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// The raw garbage value we last warned about, so an unparseable env var warns once per
// distinct value per process instead of once per step. Keyed on the raw string: a
// changed env value is a new key, so it warns (and parses) afresh.
let warnedUltrafastOffUntilRaw: string | undefined;

// Read and parse `B_ULTRAFAST_OFF_UNTIL`. An unparseable non-empty value
// warns once (per distinct raw value) and then behaves as if unset. Never throws:
// anything unexpected here must not break model selection.
export function ultrafastOffUntilFromEnv(): number | undefined {
  try {
    const raw = process.env.B_ULTRAFAST_OFF_UNTIL;
    const parsed = parseUltrafastOffUntil(raw);
    if (parsed !== undefined) return parsed;
    if (raw !== undefined && raw.trim() !== "" && warnedUltrafastOffUntilRaw !== raw) {
      warnedUltrafastOffUntilRaw = raw;
      try {
        console.warn(`b: ignoring unparseable B_ULTRAFAST_OFF_UNTIL=${JSON.stringify(raw)}; ultrafast stays on`);
      } catch {
        // The turn matters more than the warning.
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Minimal structural view of a model message, enough to find its tool calls.
export interface MessageLike {
  role?: unknown;
  content?: unknown;
}

type ToolCall = { type: "tool-call"; toolName?: unknown; input?: unknown };

const toolCalls = (messages: readonly MessageLike[]): ToolCall[] =>
  messages.flatMap((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? message.content.filter(
          (part): part is ToolCall => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "tool-call",
        )
      : [],
  );

// The current turn: everything after the last user message.
const currentTurn = (messages: readonly MessageLike[]) => messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1);

function ultrafastOnValue(call: ToolCall): boolean | undefined {
  const on = (call.input as { on?: unknown } | undefined)?.on;
  return typeof on === "boolean" ? on : undefined;
}

// Read the `ultrafast` switches out of a conversation's messages:
// - `lastUltrafastOn`: `on` from the most recent `ultrafast` call anywhere in the
//   conversation (undefined when there is none, or its input carried no boolean).
// - `clearsDemotion`: true only when the most recent `ultrafast` call in the current
//   turn is `{ on: true }`. An `on: true` from an earlier turn must NOT clear a demotion:
//   the last switch anywhere in the history stays true forever once set, so clearing on
//   that would re-clear every step.
export function ultrafastSwitch(messages: readonly MessageLike[]): {
  lastUltrafastOn?: boolean;
  clearsDemotion: boolean;
} {
  const ultrafastCalls = (slice: readonly MessageLike[]) => toolCalls(slice).filter((call) => call.toolName === "ultrafast");
  const last = ultrafastCalls(messages).at(-1);
  const lastTurn = ultrafastCalls(currentTurn(messages)).at(-1);
  return {
    lastUltrafastOn: last !== undefined ? ultrafastOnValue(last) : undefined,
    clearsDemotion: lastTurn !== undefined && ultrafastOnValue(lastTurn) === true,
  };
}

// The root session id a conversation is keyed by: a delegated session keys on its top-level
// session, a root session on itself. Mirrors fireworks-cache.ts.
export function rootSessionId(session: { id: string; parent?: { rootSessionId: string } } | undefined): string | undefined {
  if (!session) return undefined;
  const key = session.parent?.rootSessionId ?? session.id;
  return key ? key : undefined;
}

// Demotion after a fallback: when a fireworks attempt has actually fallen back to DeepSeek
// in a conversation, the next steps/turns start directly on DeepSeek for DEMOTION_MS
// instead of paying the watchdog budget again, then fireworks is tried again. An
// `ultrafast(on: true)` in the same turn clears the demotion immediately (clearDemotion,
// called by decideUltrafast when ultrafastSwitch says so); one from an earlier turn does not.
//
// What counts as a demotion-worthy fallback (the decision lives in ultrafastModel's
// onFallback in model-fallback.ts, using noteTtftTrip below): an `error` fallback demotes
// immediately, because the primary is broken. A single `ttft` fallback does NOT: production showed
// one-off cold-prefill stalls tripping the watchdog while Fireworks was healthy again
// seconds later, and pinning the whole conversation to the paid model for DEMOTION_MS
// over one stall cost real money for no benefit. Only a SECOND ttft trip inside the
// demotion window — the sustained-degradation case — pins the conversation.
//
// This stickiness is best-effort in-process state: a Map keyed by the session's root
// session id with an expiry. Serverless instances are not shared, so a demotion recorded
// on one instance may not be seen by a later step that lands on another instance, and it
// may not stick across instances at all. That is accepted: the per-call TTFT watchdog in
// model-fallback.ts still protects every individual call that starts on fireworks.
const demotionExpiryBySession = new Map<string, number>();

// Last ttft watchdog trip per session (epoch ms), so a second trip inside DEMOTION_MS
// can be told from a one-off stall. Same best-effort in-process caveat as the demotion
// map above, and the same wholesale bound as turn-clock.ts: past 200 entries the map is
// cleared rather than pruned — forgetting trips is fine, growing without bound is not.
const MAX_TRACKED_TTFT_TRIPS = 200;
const lastTtftTripBySession = new Map<string, number>();

export function demoteSession(rootId: string | undefined, now: number = Date.now()): void {
  if (rootId) demotionExpiryBySession.set(rootId, now + DEMOTION_MS);
}

// Record a ttft watchdog trip for a session and say whether it demotes: true only when
// a previous ttft trip for the same session is still inside DEMOTION_MS (the boundary
// counts as expired, matching getDemotionExpiry). The trip is always re-stamped to
// `now`, so a trip after an expired window starts a fresh pair. On a demoting (second)
// trip this also pins the demotion itself via demoteSession(rootId, now), so the outcome
// does not depend on the caller remembering to demote; ultrafastModel still demotes
// conditionally on this return value, with the same `now`, which is then a repeat of
// the same pin rather than a second, later one.
export function noteTtftTrip(rootId: string | undefined, now: number = Date.now()): boolean {
  if (!rootId) return false;
  const previous = lastTtftTripBySession.get(rootId);
  const secondWithinWindow = previous !== undefined && previous + DEMOTION_MS > now;
  if (lastTtftTripBySession.size > MAX_TRACKED_TTFT_TRIPS) lastTtftTripBySession.clear();
  lastTtftTripBySession.set(rootId, now);
  if (secondWithinWindow) demoteSession(rootId, now);
  return secondWithinWindow;
}

export function clearDemotion(rootId: string | undefined): void {
  if (!rootId) return;
  demotionExpiryBySession.delete(rootId);
  // An explicit `ultrafast(on: true)` fully resets the session: the next ttft trip
  // after a clear counts as a first trip again, not as the second of a pair.
  lastTtftTripBySession.delete(rootId);
}

// The recorded demotion expiry for a session, or undefined when there is none or it has
// expired at `now` (expired entries are pruned on read).
export function getDemotionExpiry(rootId: string | undefined, now: number = Date.now()): number | undefined {
  if (!rootId) return undefined;
  const expiry = demotionExpiryBySession.get(rootId);
  if (expiry === undefined) return undefined;
  if (expiry <= now) {
    demotionExpiryBySession.delete(rootId);
    return undefined;
  }
  return expiry;
}

// A conversation's `ultrafast(on: false)` opt-out lives in the message history, and
// compaction rewrites that history, dropping the assistant message that carried the
// tool call — so without a memory of its own the opt-out would silently disappear
// mid-conversation and the session would flip back to ultrafast. Remembering the last
// switch seen solves the observed case: history still wins when it has a switch, an
// explicit `on: true` clears the remembered value (so a conversation can always be
// switched back on, and a later switch-less history stays on the ultrafast default),
// and only when history has no switch — the post-compaction case — is the remembered
// value used.
//
// This stickiness is best-effort in-process state, like the demotion map above: a Map
// keyed by the session's root session id. Serverless instances are not shared, so a
// switch recorded on one instance may not be seen by a later step that lands on
// another instance, and it may not stick across instances at all. That is accepted:
// this fixes the same-instance mid-turn case, which is the observed one, and when the
// memory is not there the history/default rules apply exactly as before.
const ultrafastOnBySession = new Map<string, boolean>();

export function rememberUltrafastSwitch(rootId: string | undefined, on: boolean): void {
  if (!rootId) return;
  if (on) ultrafastOnBySession.delete(rootId);
  else ultrafastOnBySession.set(rootId, on);
}

export function rememberedUltrafastOn(rootId: string | undefined): boolean | undefined {
  if (!rootId) return undefined;
  return ultrafastOnBySession.get(rootId);
}

// Test support: forgets a session's remembered switch, so a test starts from a known state.
export function clearUltrafastSwitchMemory(rootId: string | undefined): void {
  if (rootId) ultrafastOnBySession.delete(rootId);
}
