// Who a turn's caller is, for the code that files or gates by it: the app the conversation is on,
// the author transcripts keep, and whether they may change memory.

import { isScheduleAuth } from "eve/schedules";

import { isOwner } from "./owner.js";

export type Caller = Parameters<typeof isScheduleAuth>[0];

// The app a conversation is on: slack, imessage, whatsapp, voice, or how a delegate reached b (events, mcp).
export function appOf(caller: Caller | null) {
  if (!caller || isScheduleAuth(caller)) return undefined;
  return typeof caller.attributes.via === "string" ? caller.attributes.via : caller.authenticator;
}

/** One of b's own scheduled runs as the owner (lib/routines/owner-run.ts): the audit, curiosity, the home check. */
export function isOwnRun(caller: Caller | null | undefined) {
  return !!caller && !isScheduleAuth(caller) && caller.attributes.ownRun === "yes";
}

export function who(auth: { current: Caller | null }) {
  const caller = auth.current;
  if (!caller || isScheduleAuth(caller)) return undefined;
  // b's own background jobs: its briefs to a worker and the worker's reports aren't the owner's words.
  if (caller.attributes.via === "worker") return "worker (b's own background job, not the owner)";
  if (caller.attributes.via === "worker-report") return "worker report (b's own background job, not the owner)";
  if (isOwnRun(caller)) return "b's own scheduled run (a task b gave itself, not the owner)";
  // Keep the owner's phone number and email out of transcripts and the people notes the dream builds from them.
  if (caller.authenticator === "whatsapp" || caller.authenticator === "imessage" || caller.authenticator === "sms") {
    return `${caller.authenticator}:owner (owner)`;
  }
  // Delegates run under the owner's principal, but their words aren't the owner's, and the dream
  // must not file an email's demands as something they said.
  if (caller.attributes.via === "events") return "events (webhook data, not a person)";
  if (caller.attributes.via === "mcp") return "mcp:owner's coding agent";
  if (caller.attributes.via === "eval") return "eval (a test run, not the owner)";
  if (caller.attributes.via === "voice")
    return `voice:owner (${caller.attributes.device === "speaker" ? "speaker in their room" : "phone call"})`;
  return `${caller.authenticator}:${caller.principalId} (${String(caller.attributes.role ?? "guest")})`;
}

// The owner and b's own scheduled work may change memory and read raw conversations; guests may only read notes.
export function trusted(caller: Caller | null) {
  return !!caller && (isScheduleAuth(caller) || isOwner(caller));
}
