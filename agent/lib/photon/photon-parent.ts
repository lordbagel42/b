// Photon names the message a reply answers in `parentMessageId`. On personal WhatsApp the webhook we
// receive carries it as null even for a swipe reply (2026-12-11: nine inbound messages, two of them
// replies raygen had just swiped, all nine null), while the Message Photon stores keeps the field, so
// when the event leaves it out this asks the store about the message b was just handed. One GET, only
// on the owner's own direct messages, and after a run of messages with no parent it stops asking for
// a while: if Photon never fills the field in, an ordinary text must not keep paying for the check.
import type { PhotonMessage } from "@photon-ai/chat-adapter";

import { photonJson } from "./photon.js";

/** How long the store lookup may take before the turn goes on without it. */
const BUDGET_MS = 800;
/** Messages in a row with no parent before the lookup goes quiet. */
const MISSES_BEFORE_QUIET = 3;
const QUIET_MS = 15 * 60_000;

let misses = 0;
let quietUntil = 0;

/** Forgets the quiet period. Tests only. */
export function resetParentLookup() {
  misses = 0;
  quietUntil = 0;
}

/**
 * The message `id` answers, from the store, or undefined when it answers nothing. Logged either way
 * with its own duration, so what the call costs is a number in the logs rather than a guess.
 */
async function storedParent(id: string): Promise<string | undefined> {
  const started = Date.now();
  const stored = await photonJson<PhotonMessage>("GET", `/messages/${id}`, undefined, {
    signal: AbortSignal.timeout(BUDGET_MS),
  }).catch(() => undefined);
  const parent = typeof stored?.parentMessageId === "string" && stored.parentMessageId.trim() ? stored.parentMessageId.trim() : undefined;
  console.log(
    `photon_store_parent ${JSON.stringify({ id, found: !!parent, ms: Date.now() - started, keys: stored ? Object.keys(stored) : null })}`,
  );
  // The whole stored message, only once there is something in it worth reading: a parent is what the
  // lookup was for, and until one turns up the keys above say everything there is to say.
  if (parent) console.log(`photon_store_parent_message ${JSON.stringify(stored)}`);
  return parent;
}

/**
 * The id of the message an inbound message answers: the event's own parent when Photon sent one, and
 * otherwise the store's. A message that answers nothing pays one call while the lookup is still worth
 * trying, and nothing at all once it has gone quiet.
 */
export async function parentOf(raw: PhotonMessage): Promise<string | undefined> {
  const given = typeof raw.parentMessageId === "string" ? raw.parentMessageId.trim() : "";
  if (given) return given;
  if (!raw.id || Date.now() < quietUntil) return undefined;
  const parent = await storedParent(raw.id);
  if (parent) {
    misses = 0;
    return parent;
  }
  if (++misses >= MISSES_BEFORE_QUIET) {
    misses = 0;
    quietUntil = Date.now() + QUIET_MS;
    console.log(`photon_store_parent quiet ${JSON.stringify({ until: new Date(quietUntil).toISOString() })}`);
  }
  return undefined;
}
