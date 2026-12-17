// Work started before b knows it will be needed, to save the caller the wait: a guess at the first
// sentence of the answer, a whole small-talk reply, or the saved confirmation of an action, each
// already synthesized. Nothing here is heard unless the confirmed turn says the same words
// (lib/voice/voice-turn.ts speakSentence).

import { chatReply, phoneChat } from "./phone-chat.js";
import { speak } from "./voice-audio.js";
import type { Call } from "./voice-call.js";
import { predictSentence } from "./voice-prediction.js";
import { isSpeech } from "./voice-words.js";

export type Prediction = {
  cancel: AbortController;
  question?: string;
  text?: string;
  audio?: Promise<Uint8Array>;
  ready?: Uint8Array;
  chat?: Promise<string | undefined>;
};

/** Whether these words can take the short path: a standalone reply with no agent turn behind it (lib/voice/phone-chat.ts). */
export const canChat = (call: Call, words: string) =>
  call.chatting && !call.watchingPage && !call.lastSaid.trim().endsWith("?") && phoneChat(words);

// What the predictor sees of this call: the last two confirmed questions and what b said back.
export function remember(call: Call, role: "user" | "assistant", content: string) {
  if (!content.trim()) return;
  call.recent.push({ role, content: content.trim() });
  call.recent.splice(0, Math.max(0, call.recent.length - 4));
}

/** Fills `candidate` with a likely first sentence for `words`, and its audio. */
export async function prepare(call: Call, candidate: Prediction, words: string) {
  if (call.device === "huddle" || words.length > 300 || !isSpeech(words)) return;
  if (canChat(call, words)) candidate.chat = chatReply(words, candidate.cancel.signal).catch(() => undefined);
  else if (!words.endsWith("?")) return;
  candidate.question = words;
  const signal = AbortSignal.any([candidate.cancel.signal, AbortSignal.timeout(1800)]);
  const text = await (candidate.chat ?? predictSentence(words, call.recent, signal));
  if (!text || signal.aborted) return;
  candidate.text = text;
  candidate.audio = speak(text, call.rate, signal);
  if (candidate.chat) candidate.ready = await candidate.audio;
  else candidate.audio.catch(() => undefined);
}

/** Fills `candidate` with the reply saved for the phrase `tool` is running for, and its audio. */
export async function prepareReply(call: Call, transcript: string, tool: string, candidate: Prediction) {
  const signal = AbortSignal.any([candidate.cancel.signal, AbortSignal.timeout(1800)]);
  const { findPhrase, phraseOf } = await import("../abilities/abilities.js");
  const phrase = phraseOf(transcript);
  const saved = phrase && (await findPhrase(phrase));
  if (!saved || `do_${saved.slug}`.slice(0, 64) !== tool || !saved.reply || signal.aborted) return;
  candidate.text = saved.reply;
  candidate.audio = speak(saved.reply, call.rate, signal);
  const audio = await candidate.audio;
  if (!signal.aborted && audio.length) candidate.ready = audio;
}
