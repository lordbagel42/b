// Audio in and out for the phone line, all of it on Vercel.
//
// The bridge on the PBX used to be smart: ElevenLabs did turn detection, transcription and speech for
// it. Now the bridge is a dumb socket that pumps AudioSocket frames and everything else happens here,
// which is why the free Fish Audio models matter, and why the formats have to be right.
//
// Everything is signed 16-bit little-endian mono PCM: 8 kHz for AudioSocket on the phone line, 16 kHz
// for the Hey B speaker. PCM in gets a WAV header before it reaches a transcription model (they want a
// container, not bare samples), and speech is resampled to the caller's rate on the way out.

import { experimental_generateSpeech as generateSpeech, experimental_resampleAudio as resampleAudio, transcribe } from "ai";

import { clearVoiceCache, currentVoice, type Voice } from "./voice.js";

/** $0 on the AI Gateway. Batch, not streaming, which is why a turn waits for end of speech. */
export const STT_MODEL = "fish-audio/transcribe-2-pro";

/**
 * $0 per character on the AI Gateway, verified in the gateway model catalog: the same price as the
 * free endpoint (s3-pro-free). This is the built-in fallback when no voice is configured in the DB
 * (lib/voice.ts), and s3-pro is the same model without the free endpoint's slowness and missing
 * latency and uptime guarantees, which realtime phone audio cannot live with.
 */
export const TTS_MODEL = "fish-audio/s3-pro";

/** A male, General American voice from Fish's library. Without one, Fish picks a new voice every call. Also the built-in fallback. */
export const TTS_VOICE = "802e3bc2b27e49c2995d23ef70e6ac89";

/** What AudioSocket expects: slin, 8 kHz, mono, 16-bit. */
export const SAMPLE_RATE = 8000;

/** 20 ms of 8 kHz mono 16-bit audio: one AudioSocket frame. */
export const FRAME_BYTES = SAMPLE_RATE * 0.02 * 2;

/** Wraps bare 16-bit mono PCM in a WAV header, because transcription models want a container. */
export function wavFromPcm(pcm: Uint8Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format: PCM
  view.setUint16(22, 1, true); // channels: mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, pcm.length, true);

  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return out;
}

/** Loudness of a 16-bit PCM frame, 0..1. Used only to tell speech from silence. */
export function level(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

/** One utterance of PCM as text. Empty when the model hears nothing. */
export async function transcribePcm(pcm: Uint8Array, sampleRate = SAMPLE_RATE, signal?: AbortSignal): Promise<string> {
  const result = await transcribe({ model: STT_MODEL, audio: wavFromPcm(pcm, sampleRate), abortSignal: signal });
  // Fish labels its transcripts, as in "<|speaker:0|> [composed] Ringing your desk phone."
  return (result.text ?? "")
    .replace(/<\|[^|]*\|>/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .trim();
}

/** Bare 16-bit samples and their rate from a PCM WAV file, wherever its data chunk sits. */
function pcmFromWav(wav: Uint8Array): { pcm: Uint8Array; rate: number } {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("speech isn't a WAV file");
  let rate = 0;
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const size = view.getUint32(offset + 4, true);
    if (tag(offset) === "fmt ") {
      if (view.getUint16(offset + 8, true) !== 1 || view.getUint16(offset + 10, true) !== 1 || view.getUint16(offset + 22, true) !== 16) {
        throw new Error("speech isn't 16-bit mono PCM");
      }
      rate = view.getUint32(offset + 12, true);
    } else if (tag(offset) === "data") {
      // Streamed WAVs leave the size unset (0xffffffff), so the data runs to the end of the file.
      return { pcm: wav.subarray(offset + 8, Math.min(wav.length, offset + 8 + size)), rate };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("speech WAV has no data");
}

/**
 * One line of text as 16-bit mono PCM at `sampleRate`.
 *
 * The model and voice come from lib/voice.ts when the owner has set one, and from the Fish
 * constants above otherwise. Fish's streaming speech fails on the AI Gateway ("Connection error
 * on AI Gateway speech stream"), and it ignores a requested PCM rate, so this asks for a whole
 * WAV (44.1 kHz, about a second per sentence) and resamples it. Callers speak sentence by
 * sentence to keep the wait short.
 *
 * A voice passed in is used as given and its errors throw, so a pinned voice (such as a tour
 * line) fails loudly instead of silently sounding like Fish. A configured voice that throws
 * falls back to Fish once, after clearing the voice cache so the next sentence does not retry
 * the broken voice.
 */
export async function speak(text: string, sampleRate = SAMPLE_RATE, signal?: AbortSignal, voice?: Voice): Promise<Uint8Array> {
  const trimmed = text.trim();
  if (!trimmed) return new Uint8Array();
  if (voice) return synthesise(trimmed, voice, sampleRate, signal);
  const configured = await currentVoice();
  if (!configured) return synthesise(trimmed, { model: TTS_MODEL, voiceId: TTS_VOICE }, sampleRate, signal);
  try {
    return await synthesise(trimmed, configured, sampleRate, signal);
  } catch (error) {
    console.error("voice TTS failed with the configured voice, falling back to Fish", { model: configured.model, voiceId: configured.voiceId }, error);
    await clearVoiceCache();
    return synthesise(trimmed, { model: TTS_MODEL, voiceId: TTS_VOICE }, sampleRate, signal);
  }
}

/** generateSpeech plus WAV decode plus resample, for one concrete model and voice. */
async function synthesise(text: string, { model, voiceId }: Voice, sampleRate: number, signal?: AbortSignal): Promise<Uint8Array> {
  const { audio } = await generateSpeech({ model, text, voice: voiceId, outputFormat: "wav", abortSignal: signal });
  const { pcm, rate } = pcmFromWav(audio.uint8Array);
  const samples = new Float32Array(pcm.length >> 1);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(i * 2, true) / 32768;
  const resampled = rate === sampleRate ? samples : resampleAudio(samples, rate, sampleRate);
  const out = new Uint8Array(resampled.length * 2);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < resampled.length; i += 1) {
    outView.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, resampled[i])) * 32767), true);
  }
  return out;
}
