// Listening: finds where each utterance starts and ends in the audio coming in, transcribes it, and
// queues it as a turn. The phone line and the huddle end an utterance on a pause here; the speaker
// finds the end itself and says so (`{"type":"end"}`). While the caller is still talking, b already
// transcribes what it has, to stop its own speech when they talk over it and to get ahead on the reply.

import type { WebSocketPeer } from "eve/channels";

import { level, transcribePcm } from "./voice-audio.js";
import { close, reset, type Call } from "./voice-call.js";
import { cutOff, playing } from "./voice-playback.js";
import { clear, tell } from "./voice-protocol.js";
import { canChat, prepare, type Prediction } from "./voice-speculation.js";
import { answer } from "./voice-turn.js";
import { HANG_UP, isJustListening, isSpeech, pauseMs } from "./voice-words.js";

/** Louder than this counts as speech. 8 kHz phone audio sits well above it. */
const SPEECH_LEVEL = 0.012;

/** Shorter than this is a cough or a click, not something to transcribe. */
const MIN_UTTERANCE_MS = 350;

/** Give up on one utterance rather than holding audio forever. */
const MAX_UTTERANCE_MS = 20_000;

/** The caller talking this long over b cuts it off. Louder than plain speech, so line echo of b can't. */
const BARGE_MS = 260;
const BARGE_LEVEL = SPEECH_LEVEL * 2;

// Fish can reverse a short command when the leading silence changes. Check both versions
// during the same pause. A contradiction is different from a failed upload: ask again.
async function phoneDraft(clip: Buffer, rate: number, signal: AbortSignal) {
  const [words, check] = await Promise.all([
    transcribePcm(Buffer.concat([Buffer.alloc(rate), clip]), rate, signal),
    transcribePcm(clip, rate, signal).catch(() => undefined),
  ]);
  if (!check || !words) return words;
  const negated = /\b(?:no|not|never|don['’]?t|cancel)\b/i;
  const direction = (s: string) =>
    s
      .toLowerCase()
      .match(/\b(on|off)\b/g)
      ?.join(" ");
  const a = direction(words);
  const b = direction(check);
  if ((a && b && a !== b) || negated.test(words) !== negated.test(check) || HANG_UP.test(words) !== HANG_UP.test(check)) return null;
  // Don't split a hesitant "turn ... the lights on" if either reading is unfinished.
  if (pauseMs(check) === 1100) return check;
  return words;
}

/** One frame of the caller's audio: signed 16-bit little-endian mono PCM at call.rate. */
export function hear(call: Call, peer: WebSocketPeer, frame: Uint8Array) {
  if (!frame.length || frame.length % 2) return;
  const loudness = level(frame);
  // The speaker already gates speech locally. Even a quiet continuation
  // invalidates the draft, and only Vosk's explicit end can commit it.
  const speaker = call.device === "speaker";
  let threshold = speaker ? 0.003 : SPEECH_LEVEL;
  // Follow the background on a noisy line, but keep quiet consonants and corrections
  // on a clean one. Require a normal speech peak before opening a phone turn.
  if (call.device === "phone") {
    call.levels.push(loudness);
    if (call.levels.length > 15) call.levels.shift();
    if (call.speaking) threshold = Math.min(SPEECH_LEVEL, Math.max(0.003, Math.min(...call.levels) * 1.5));
  }
  const heard = loudness >= threshold;
  call.bytes += frame.length;
  if (speaker && call.bytes > MAX_UTTERANCE_MS * call.bytesPerMs) {
    call.preview?.cancel.abort();
    call.preview = undefined;
    call.draft?.cancel.abort();
    call.draft = undefined;
    return;
  }
  call.buffer.push(frame);

  if (!speaker && playing(call)) bargeIn(call, peer, frame, loudness);
  else call.bargeMs = 0;

  call.silenceMs = heard ? 0 : call.silenceMs + frame.length / call.bytesPerMs;
  if (heard) {
    call.speaking = true;
    call.voicedMs += frame.length / call.bytesPerMs;
    if (call.draft) {
      call.preview?.cancel.abort();
      call.preview = undefined;
    }
    call.draft?.cancel.abort();
    call.draft = undefined;
    call.partial = "";
  }
  if (!speaker && !call.speaking) {
    while (call.bytes > call.bytesPerMs * 120) call.bytes -= call.buffer.shift()!.length;
    return;
  }
  const tooLong = call.bytes >= MAX_UTTERANCE_MS * call.bytesPerMs;
  // Limit overlapping uploads to four short prefixes and one live preview.
  if (call.device !== "huddle" && heard && call.voicedMs >= 350 && call.bytes >= call.nextPreviewMs * call.bytesPerMs) {
    previewAhead(call, peer);
  }
  // While Fish is still deciding whether this is an unfinished phrase, keep listening.
  // We would have to wait for that same request after flushing anyway.
  const awaitingWords = call.device === "phone" && call.draft?.pending;
  if (!speaker && (tooLong || (!awaitingWords && call.silenceMs >= pauseMs(call.partial)))) {
    flush(call, peer);
  } else if (
    !call.draft &&
    call.attempts < (call.chatting && call.bytes > 2500 * call.bytesPerMs ? 3 : 2) &&
    call.voicedMs >= 80 &&
    call.silenceMs >= (call.device === "phone" ? (call.attempts === 2 ? 120 : 240) : speaker ? 100 : 180) &&
    call.bytes >= MIN_UTTERANCE_MS * call.bytesPerMs
  ) {
    draftAhead(call, peer);
  }
}

// Talking over b cuts it off, like on a real call: stop this answer and drop what the bridge
// still has queued to play. What the caller says carries on as the next utterance.
function bargeIn(call: Call, peer: WebSocketPeer, frame: Uint8Array, loudness: number) {
  if (loudness >= BARGE_LEVEL) call.bargeMs += Math.min(100, frame.length / call.bytesPerMs);
  else if (call.bargeMs < BARGE_MS && call.silenceMs >= 100) call.bargeMs = 0;
  // A short sample can stop playback, never start an agent turn.
  if (!call.probe && call.bargeMs >= BARGE_MS) {
    const cancel = (call.probe = new AbortController());
    void transcribePcm(Buffer.concat(call.buffer), call.rate, cancel.signal)
      .then((words) => {
        if (!cancel.signal.aborted) cutOff(call, peer, words);
      })
      .catch(() => undefined);
  }
}

/** While they're still talking: transcribes what's been said so far, to get speech ready for it. */
function previewAhead(call: Call, peer: WebSocketPeer) {
  call.preview?.cancel.abort();
  call.preview = undefined;
  if (call.bytes <= 4000 * call.bytesPerMs) {
    const candidate: Prediction = { cancel: new AbortController() };
    call.preview = candidate;
    void transcribePcm(Buffer.concat(call.buffer), call.rate, candidate.cancel.signal)
      .then((words) => {
        if (call.preview !== candidate) return;
        if (call.device === "phone") cutOff(call, peer, words);
        return prepare(call, candidate, words);
      })
      .catch(() => undefined);
  }
  call.nextPreviewMs = call.bytes / call.bytesPerMs + 800;
}

/** At a short pause: transcribes the utterance so far, in case the pause turns out to be its end. */
function draftAhead(call: Call, peer: WebSocketPeer) {
  const speaker = call.device === "speaker";
  const chatOnly = ++call.attempts > 2;
  const cancel = new AbortController();
  // Give Fish room around short phone commands. Keep the real final consonants,
  // then pad the remaining pause without waiting for it on the line.
  const shortPhone = call.device === "phone" && call.bytes <= 2500 * call.bytesPerMs;
  const pad = shortPhone ? Math.max(0, 700 - call.silenceMs) : call.device === "phone" ? 400 : 0;
  const clip = Buffer.concat(call.buffer, call.bytes + pad * call.bytesPerMs);
  const transcribe = shortPhone ? phoneDraft : transcribePcm;
  const result = transcribe(clip, call.rate, AbortSignal.any([cancel.signal, AbortSignal.timeout(1000)]))
    .then((words) => {
      // After two pauses keep the full-clip recheck for commands and corrections.
      if (chatOnly && words && !canChat(call, words)) return undefined;
      // After flush the real turn can start immediately. Don't pay for a second model race.
      if (call.draft?.cancel !== cancel || !words) return words;
      if (call.device === "phone") cutOff(call, peer, words);
      call.partial = words;
      if (call.preview?.question === words || (!speaker && call.silenceMs >= pauseMs(words))) return words;
      call.preview?.cancel.abort();
      call.preview = undefined;
      void prepare(call, call.draft, words).catch(() => undefined);
      return words;
    })
    .catch(() => undefined);
  call.draft = { cancel, result, pending: true };
  if (call.device === "phone") {
    void result.then((words) => {
      if (call.draft?.cancel !== cancel) return;
      call.draft.pending = false;
      if (call.silenceMs >= pauseMs(words ?? "")) flush(call, peer);
    });
  }
}

/** The utterance is over: queues it as a turn, with whatever was transcribed and prepared for it so far. */
export function flush(call: Call, peer: WebSocketPeer) {
  const queuedAt = Date.now();
  // Every utterance gets exactly one "turn end", in order, so the speaker can count what's open.
  if (
    call.bytes < MIN_UTTERANCE_MS * call.bytesPerMs ||
    call.bytes > MAX_UTTERANCE_MS * call.bytesPerMs ||
    (call.device !== "speaker" && call.voicedMs < 80)
  ) {
    reset(call);
    call.queue = call.queue.then(() => tell(call, peer, { type: "turn", state: "end" }));
    return;
  }
  const utterance = Buffer.concat(call.buffer);
  const early = call.draft;
  const prediction = call.preview?.question ? call.preview : early;
  if (prediction) call.predictions.add(prediction.cancel);
  if (prediction === call.preview) call.preview = undefined;
  call.draft = undefined;
  reset(call);
  const turn = ++call.turns;
  const speaker = call.speaker;
  const finalText = call.transcription.then(async () => {
    const words = await early?.result;
    if (call.closed || turn <= call.hushed || words === null) return;
    // A number can be an answer. Recheck an isolated number against the entire utterance
    // before trusting it: a short draft of a spoken command can sound like a percentage.
    if (words && (!/^\W*\d+[\d.,% ]*$/.test(words) || call.lastSaid.trim().endsWith("?"))) return words;
    return transcribePcm(utterance, call.rate).catch((error) => {
      console.warn("voice STT failed", error);
      return undefined;
    });
  });
  // A caller can disconnect even while the previous Eve turn is still running. Wait for
  // the endpoint (never a rolling transcript), but not for the answer queue or synthesis.
  const transcript = finalText.then((text) => {
    if (call.device === "phone" && !call.closed && text && HANG_UP.test(text.trim())) {
      call.archive?.write("user", utterance, text, call.sessionId);
      close(call);
      clear(peer);
      peer.close(1000, "caller hung up");
      return;
    }
    // The caller may have finished speaking before the first audio arrived.
    if (call.device === "phone" && text) cutOff(call, peer, text);
    return text;
  });
  call.transcription = transcript;
  // The words are final, and the turn still has eve's delivery and setup ahead of it: start its
  // recall now so the turn finds it done (lib/memory/recall-ahead.ts). Not before the previous turn
  // settles, so notes it wrote are matched. Huddles can be guests' turns.
  if (call.device !== "huddle") {
    void Promise.all([transcript, call.queue])
      .then(async ([text]) => {
        if (!text || call.closed || !isSpeech(text) || isJustListening(text, call.lastSaid)) return;
        const { recallAhead } = await import("../memory/recall-ahead.js");
        await recallAhead("voice", text, true);
      })
      .catch(() => undefined);
  }
  call.queue = call.queue
    .then(() => answer(call, peer, utterance, turn, speaker, transcript, queuedAt, prediction))
    .finally(() => {
      if (prediction) {
        prediction.cancel.abort();
        call.predictions.delete(prediction.cancel);
      }
    })
    .catch((error) => console.error("voice queue failed", error));
}
