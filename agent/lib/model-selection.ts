// Which model a step starts on: ultrafast (Fireworks Nexus, behind the watchdog in
// model-fallback.ts) or plain DeepSeek. Pure decision plus the demotion map below.
//
// Decision, in order:
// 1. Background workers never use ultrafast (agent.ts also returns before this, but the
//    rule lives here too so the pure function is safe to call on its own).
// 2. The most recent `ultrafast` tool call in the conversation wins: { on: false }
//    keeps the conversation on DeepSeek, { on: true } switches back to ultrafast.
// 3. A demotion (see below) that has not expired yet starts steps on DeepSeek.
// 4. Otherwise ultrafast is the default.
export const DEMOTION_MS = 5 * 60 * 1000;

export interface UltrafastDecisionInput {
  /** `ctx.session.auth.current.attributes.via`, when present. */
  via?: unknown;
  /** `on` from the most recent `ultrafast` tool call, or undefined when it was never called with a boolean. */
  lastUltrafastOn?: boolean;
  /** Epoch ms until which a fallback demotion lasts, if one is recorded. */
  demotedUntil?: number;
  /** Clock, injectable for tests. Defaults to Date.now(). */
  now?: number;
}

export function selectUltrafast(input: UltrafastDecisionInput = {}): boolean {
  if (input.via === "worker") return false;
  if (input.lastUltrafastOn === false) return false;
  if (input.lastUltrafastOn === true) return true;
  const now = input.now ?? Date.now();
  return !(input.demotedUntil !== undefined && input.demotedUntil > now);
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

// Demotion after a fallback: once a fireworks attempt has actually fallen back to DeepSeek
// in a conversation, the next steps/turns start directly on DeepSeek for DEMOTION_MS
// instead of paying the watchdog budget again, then fireworks is tried again. An explicit
// `ultrafast(on: true)` clears the demotion immediately (clearDemotion, called in agent.ts).
//
// This stickiness is best-effort in-process state: a Map keyed by the session's root
// session id with an expiry. Serverless instances are not shared, so a demotion recorded
// on one instance may not be seen by a later step that lands on another instance, and it
// may not stick across instances at all. That is accepted: the per-call TTFT watchdog in
// model-fallback.ts still protects every individual call that starts on fireworks.
const demotionExpiryBySession = new Map<string, number>();

export function demoteSession(rootId: string | undefined, now: number = Date.now()): void {
  if (rootId) demotionExpiryBySession.set(rootId, now + DEMOTION_MS);
}

export function clearDemotion(rootId: string | undefined): void {
  if (rootId) demotionExpiryBySession.delete(rootId);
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
