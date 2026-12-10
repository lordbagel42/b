// Which model a step starts on: ultrafast (Fireworks Nexus, behind the watchdog in
// model-fallback.ts) or plain DeepSeek. Pure decision plus the demotion map below.
//
// Decision, in order:
// 1. Background workers never use ultrafast (agent.ts also returns before this, but the
//    rule lives here too so the pure function is safe to call on its own).
// 2. A demotion (see below) that has not expired yet starts steps on DeepSeek. This
//    applies to the owner too — it exists to stop paying the watchdog budget repeatedly.
// 3. Anyone who is not the owner stays on DeepSeek. Ultrafast bills the owner's Fireworks
//    Nexus account (the same reason the `ultrafast` tool is owner-only), so guests must
//    not silently start that bill. If he ever wants ultrafast for everyone, this is one
//    line to change: pass `owner: true` unconditionally in agent.ts's selectUltrafast call.
// 4. The most recent `ultrafast` tool call in the conversation: { on: false } keeps the
//    conversation on DeepSeek, { on: true } switches back to ultrafast.
// 5. Otherwise ultrafast is the default (owner only, per rule 3).
export const DEMOTION_MS = 5 * 60 * 1000;

export interface UltrafastDecisionInput {
  /** `ctx.session.auth.current.attributes.via`, when present. */
  via?: unknown;
  /** Whether the caller is the owner (`isOwner` in owner.ts). Absent means not owner: fail closed. */
  owner?: boolean;
  /** `on` from the most recent `ultrafast` tool call, or undefined when it was never called with a boolean. */
  lastUltrafastOn?: boolean;
  /** Epoch ms until which a fallback demotion lasts, if one is recorded. */
  demotedUntil?: number;
  /** Clock, injectable for tests. Defaults to Date.now(). */
  now?: number;
}

export function selectUltrafast(input: UltrafastDecisionInput = {}): boolean {
  if (input.via === "worker") return false;
  const now = input.now ?? Date.now();
  if (input.demotedUntil !== undefined && input.demotedUntil > now) return false;
  if (!input.owner) return false;
  if (input.lastUltrafastOn === false) return false;
  if (input.lastUltrafastOn === true) return true;
  return true;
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

// Demotion after a fallback: once a fireworks attempt has actually fallen back to DeepSeek
// in a conversation, the next steps/turns start directly on DeepSeek for DEMOTION_MS
// instead of paying the watchdog budget again, then fireworks is tried again. An
// `ultrafast(on: true)` in the same turn clears the demotion immediately (clearDemotion,
// called in agent.ts when ultrafastSwitch says so); one from an earlier turn does not.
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
