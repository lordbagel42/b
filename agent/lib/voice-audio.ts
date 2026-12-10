// Audio in and out for the phone line, all of it on Vercel.
//
// The bridge on the PBX used to be smart: ElevenLabs did turn detection, transcription and speech for
// it. Now the bridge is a dumb socket that pumps AudioSocket frames and everything else happens here —
// which is why the free Fish Audio models matter, and why the formats have to be right.
//
// AudioSocket carries signed 16-bit little-endian mono PCM at 8 kHz and nothing else. So PCM in gets a
// WAV header before it reaches a transcription model (they want a container, not bare samples), and
// speech goes out requested as 8 kHz PCM so nothing has to be resampled on the way back.

import { experimental_streamSpeech as streamSpeech, experimental_transcribe as transcribe } from "ai";

/** $0 on the AI Gateway. Batch, not streaming, which is why a turn waits for end of speech. */
export const STT_MODEL = "fish-audio/transcribe-2-pro";

/** $0 on the AI Gateway. */
export const TTS_MODEL = "fish-audio/s3-pro-free";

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

/** One utterance of 8 kHz PCM as text. Empty when the model hears nothing. */
export async function transcribePcm(pcm: Uint8Array, signal?: AbortSignal): Promise<string> {
  const result = await transcribe({ model: STT_MODEL, audio: wavFromPcm(pcm), abortSignal: signal });
  return (result.text ?? "").trim();
}

/**
 * Speech for one line of text, as PCM frames, with the format the provider actually returned.
 *
 * The 8 kHz rate is requested rather than resampled afterwards: if the provider honours it the bytes go
 * straight out to the phone. A provider that ignores it returns another format, which would be audible
 * garbage on the line rather than an error — so the format comes back with the audio and the caller can
 * refuse it.
 */
export async function* speak(
  text: string,
  signal?: AbortSignal,
): AsyncGenerator<{ audio: Uint8Array; format: string }, void, void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  const result = streamSpeech({
    model: TTS_MODEL,
    text: trimmed,
    outputFormat: { type: "audio/pcm", rate: SAMPLE_RATE },
    abortSignal: signal,
  });
  const format = `${result.format?.type ?? "unknown"}@${result.format?.rate ?? "?"}`;
  for await (const chunk of result.audioStream) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
    if (bytes.length) yield { audio: bytes, format };
  }
}
