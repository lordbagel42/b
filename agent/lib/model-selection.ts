// Which model a step starts on: ultrafast (Fireworks Nexus, behind the watchdog in
// model-fallback.ts) or plain DeepSeek. Pure decision plus the demotion map below.
//
// Decision, in order:
// 1. Background workers never use ultrafast (agent.ts also returns before this, but the
//    rule lives here too so the pure function is safe to call on its own).
// 2. A global kill switch (`B_ULTRAFAST_OFF_UNTIL`, see ultrafastOffUntilFromEnv below)
//    keeps every conversation on DeepSeek until its deadline passes — strictly before
//    the deadline, so at the deadline ultrafast is back with no deploy. It beats an
//    explicit `ultrafast(on: true)`, but it does not touch the demotion map.
// 3. An unexpired demotion starts the step on DeepSeek (see below; it exists to stop
//    paying the watchdog budget repeatedly).
// 4. `ultrafast(on: false)` keeps the conversation on DeepSeek.
// 5. Otherwise ultrafast is the default.
// Ultrafast is the default for every conversation on every app, and
// `ultrafast(on: false)` is the per-conversation opt-out; the kill switch is the only
// global one, and it expires by itself.
export const DEMOTION_MS = 5 * 60 * 1000;

export interface UltrafastDecisionInput {
  /** `ctx.session.auth.current.attributes.via`, when present. */
  via?: unknown;
  /** `on` from the most recent `ultrafast` tool call, or undefined when it was never called with a boolean. */
  lastUltrafastOn?: boolean;
  /** Epoch ms until which a fallback demotion lasts, if one is recorded. */
  demotedUntil?: number;
  /** Epoch ms until which the global kill switch keeps ultrafast off, if one is set. */
  offUntil?: number;
  /** Clock, injectable for tests. Defaults to Date.now(). */
  now?: number;
}

export type UltrafastReason = "worker" | "off-until" | "demotion" | "opt-out" | "default";

export interface UltrafastDecision {
  ultrafast: boolean;
  reason: UltrafastReason;
}

export function selectModel(input: UltrafastDecisionInput = {}): UltrafastDecision {
  if (input.via === "worker") return { ultrafast: false, reason: "worker" };
  const now = input.now ?? Date.now();
  if (input.offUntil !== undefined && input.offUntil > now) return { ultrafast: false, reason: "off-until" };
  if (input.demotedUntil !== undefined && input.demotedUntil > now) return { ultrafast: false, reason: "demotion" };
  if (input.lastUltrafastOn === false) return { ultrafast: false, reason: "opt-out" };
  return { ultrafast: true, reason: "default" };
}

export function selectUltrafast(input: UltrafastDecisionInput = {}): boolean {
  return selectModel(input).ultrafast;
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

// Read and parse `B_ULTRAFAST_OFF_UNTIL` for agent.ts. An unparseable non-empty value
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

// Minimal structural view of a model message, enough to find `ultrafast` tool calls.
export interface MessageLike {
  role?: unknown;
  content?: unknown;
}

function ultrafastOnValue(call: { input?: unknown }): boolean | undefined {
  const on = (call.input as { on?: unknown } | undefined)?.on;
  return typeof on === "boolean" ? on : undefined;
}

// Read the `ultrafast` switches out of a conversation's messages:
// - `lastUltrafastOn`: `on` from the most recent `ultrafast` call anywhere in the
//   conversation (undefined when there is none, or its input carried no boolean).
// - `clearsDemotion`: true only when the most recent `ultrafast` call in the current
//   turn — the slice after the last user message — is `{ on: true }`. An `on: true`
//   from an earlier turn must NOT clear a demotion: the last switch anywhere in the
//   history stays true forever once set, so clearing on that would re-clear every step.
export function ultrafastSwitch(messages: readonly MessageLike[]): {
  lastUltrafastOn?: boolean;
  clearsDemotion: boolean;
} {
  const ultrafastCalls = (slice: readonly MessageLike[]) =>
    slice.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.filter(
            (part): part is { type: "tool-call"; toolName: string; input?: unknown } =>
              typeof part === "object" &&
              part !== null &&
              (part as { type?: unknown }).type === "tool-call" &&
              (part as { toolName?: unknown }).toolName === "ultrafast",
          )
        : [],
    );
  const all = ultrafastCalls(messages);
  const turnStart = messages.map((message) => message.role).lastIndexOf("user") + 1;
  const turnCalls = ultrafastCalls(messages.slice(turnStart));
  const lastTurn = turnCalls.at(-1);
  return {
    lastUltrafastOn: all.length > 0 ? ultrafastOnValue(all.at(-1)!) : undefined,
    clearsDemotion: lastTurn !== undefined && ultrafastOnValue(lastTurn) === true,
  };
}

// The root session id a conversation is keyed by: a delegated session keys on its top-level
// session, a root session on itself. Mirrors fireworks-cache.ts.
export function rootSessionId(
  session: { id: string; parent?: { rootSessionId: string } } | undefined,
): string | undefined {
  if (!session) return undefined;
  const key = session.parent?.rootSessionId ?? session.id;
  return key ? key : undefined;
}

// Demotion after a fallback: when a fireworks attempt has actually fallen back to DeepSeek
// in a conversation, the next steps/turns start directly on DeepSeek for DEMOTION_MS
// instead of paying the watchdog budget again, then fireworks is tried again. An
// `ultrafast(on: true)` in the same turn clears the demotion immediately (clearDemotion,
// called in agent.ts when ultrafastSwitch says so); one from an earlier turn does not.
//
// What counts as a demotion-worthy fallback (the decision lives in agent.ts's
// onFallback, using noteTtftTrip below): an `error` fallback demotes immediately,
// because the primary is broken. A single `ttft` fallback does NOT: production showed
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
// does not depend on the caller remembering to demote; agent.ts still demotes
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

export function clearUltrafastSwitchMemory(rootId: string | undefined): void {
  if (rootId) ultrafastOnBySession.delete(rootId);
}
