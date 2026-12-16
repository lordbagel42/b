// What b says on a call: one clip per sentence, sent in order, and stopped when the caller talks
// over it.

import type { WebSocketPeer } from "eve/channels";

import { speak } from "./voice-audio.js";
import type { Call } from "./voice-call.js";
import { clear, tell } from "./voice-protocol.js";
import { isJustListening, isSpeech, promptKey } from "./voice-words.js";

// Only fixed prompts, never caller-specific audio. At most three clips per sample rate. Shared by
// every connection on purpose: the greeting is the same clip for each call.
const prompts = new Map<string, Uint8Array>();

export function cancelPlayback(call: Call) {
  for (const controller of call.playback) controller.abort();
  call.playback.clear();
}

/**
 * Speaks one piece of text, after `previous` has been sent. Resolves to when its audio went out, or
 * to nothing when it never did: the line closed, it was cut off, or speech failed.
 */
export async function say(
  call: Call,
  peer: WebSocketPeer,
  text: string,
  previous?: Promise<void>,
  prepared?: Promise<Uint8Array> | Uint8Array,
) {
  if (!text.trim() || call.closed) return;
  const controller = new AbortController();
  call.playback.add(controller);
  const key = promptKey(text, call.rate);
  const cached = prepared instanceof Uint8Array ? prepared : key && prompts.get(key);
  try {
    // A prepared clip still in flight races a fresh request, so it can only ever save time.
    const race = new AbortController();
    const fresh = () => speak(text, call.rate, AbortSignal.any([controller.signal, race.signal]));
    const audio =
      cached ||
      (prepared instanceof Promise ? await Promise.any([prepared.then((a) => (a.length ? a : Promise.reject())), fresh()]) : await fresh());
    race.abort();
    await previous;
    if (call.closed || controller.signal.aborted || !audio.length) return;
    if (previous) tell(call, peer, { type: "said", text: text.trim() });
    peer.send(audio);
    const first = Date.now();
    if (key && !cached) prompts.set(key, audio);
    call.archive?.write("assistant", audio, text, call.sessionId);
    call.lastSaid = text;
    call.playingUntil = Math.max(first, call.playingUntil) + audio.length / call.bytesPerMs;
    return first;
  } catch (error) {
    if (!controller.signal.aborted) console.warn("voice TTS failed", error);
    await previous;
  } finally {
    call.playback.delete(controller);
  }
}

/** Stops what b is saying and silences every turn up to `through`: the newest one unless told otherwise. */
export function interrupt(call: Call, through = call.turns) {
  if (through === call.turns) {
    for (const controller of call.predictions) controller.abort();
  }
  call.hushed = Math.max(call.hushed, through);
  call.playingUntil = call.bargeMs = 0;
  cancelPlayback(call);
}

/** Whether the caller could be hearing b now: a clip is still being made, or one sent is still playing. */
export const playing = (call: Call) => Date.now() < Math.floor(call.playingUntil) || call.playback.size > 0;

/** The caller said `words` while b was talking: stop b, unless they were only listening along. */
export function cutOff(call: Call, peer: WebSocketPeer, words: string) {
  if (call.closed || !playing(call) || !isSpeech(words) || isJustListening(words, call.lastSaid)) return;
  // A later utterance can already be queued. Silence only the answer on the line.
  interrupt(call, call.device === "phone" ? call.answering : call.turns);
  clear(peer);
}
