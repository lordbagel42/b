// Voice notes on WhatsApp and iMessage.
//
// Photon hands a voice note over as an audio attachment, and b has no ears: the file would reach the
// turn as an opaque part and the words in it would be gone. So the note is read here, before the turn
// starts, and the turn is shown what it said instead.
//
// Photon carries a transcript of its own when the sender's platform made one (its VoiceMetadata says
// "when it delivers one"), and it does not transcribe anything itself. When there isn't one, b
// transcribes the audio with the same free Fish Audio model the phone line uses.
//
// Everything here is pure or injected, so a test needs no network, no key, and no Photon.

import { transcribe } from "ai";

import { STT_MODEL, cleanTranscript } from "../voice/voice-audio.js";


// Photon's own attachment ceiling is 25 MB; a voice note is a few hundred KB. Anything bigger is a
// music file or a video, and paying to transcribe that is not what this is for.
export const MAX_BYTES = 20 * 1024 * 1024;

// eve stops waiting for a channel handler after 30 seconds, and this runs before the turn exists.
const TIMEOUT_MS = 15_000;

/** An attachment b might be able to read the words out of. `load` reads its bytes. */
export type AudioFile = {
  attachmentId?: string;
  /** "voice" is a voice note; "audio" is any other audio file. */
  kind: "voice" | "audio";
  mimeType?: string;
  name?: string;
  /** Length in seconds, when anything knows it. */
  seconds?: number;
  /** The transcript the sender's platform made, when Photon passed one along. */
  transcript?: string;
  load?: () => Promise<Uint8Array | null>;
};

/** True for a file that is audio, by its type, or by the extension on its name when the type says nothing. */
function isAudio(file: AudioFile): boolean {
  const type = file.mimeType?.toLowerCase() ?? "";
  if (type.startsWith("audio/")) return true;
  if (type && type !== "application/octet-stream") return false;
  return /\.(ogg|opus|m4a|mp4|mp3|wav|caf|aac|amr|webm)$/i.test(file.name ?? "");
}

function secondsOf(durationMs: unknown): number | undefined {
  return typeof durationMs === "number" && durationMs > 0 ? Math.round(durationMs / 1000) : undefined;
}

/**
 * The voice note or audio file in a message, if it has one: a `voice` part (its own metadata carries
 * the platform transcript and length), a voice part nested in a group, or an audio attachment with no
 * voice part at all.
 */
export function audioNote(content: unknown, files: AudioFile[] = [], depth = 0): AudioFile | undefined {
  if (!content || typeof content !== "object" || depth > 3) return undefined;
  const part = content as {
    type?: unknown;
    attachmentId?: unknown;
    metadata?: { voice?: { transcript?: unknown; durationMs?: unknown } };
    parts?: unknown;
  };
  if (part.type === "voice" && typeof part.attachmentId === "string") {
    const found = files.find((file) => file.attachmentId === part.attachmentId);
    const voice = part.metadata?.voice ?? {};
    const transcript = typeof voice.transcript === "string" ? voice.transcript.trim() : "";
    return {
      attachmentId: part.attachmentId,
      kind: "voice",
      mimeType: found?.mimeType,
      name: found?.name,
      seconds: secondsOf(voice.durationMs) ?? found?.seconds,
      ...(transcript ? { transcript } : {}),
      ...(found?.load ? { load: found.load } : {}),
    };
  }
  if (Array.isArray(part.parts)) {
    for (const each of part.parts) {
      const found = audioNote(each, files, depth + 1);
      if (found) return found;
    }
  }
  if (depth === 0) {
    const audio = files.find((file) => file.kind === "audio" && isAudio(file));
    if (audio) return { ...audio, transcript: audio.transcript?.trim() || undefined };
  }
  return undefined;
}

/** The line a turn is shown in place of the audio, with the transcript when there is one. */
export function describeAudio(note: AudioFile, transcript?: string): string {
  const what = note.kind === "voice" ? "voice note" : `audio file${note.name ? ` "${note.name}"` : ""}`;
  const head = note.seconds ? `${what}, ${note.seconds}s` : what;
  const said = transcript?.replace(/\s+/g, " ").trim();
  return said ? `[${head}: "${said}"]` : `[${head}: b couldn't make out the words]`;
}

/**
 * The words in an audio file, or undefined when b can't read them (too big, the model failed, the
 * file came back empty). Never throws: a note b can't read still reaches the turn, described.
 */
export async function transcribeAudio(
  bytes: Uint8Array | null | undefined,
  options: { signal?: AbortSignal; transcribe?: typeof transcribe } = {},
): Promise<string | undefined> {
  if (!bytes?.length || bytes.length > MAX_BYTES) return undefined;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const result = await (options.transcribe ?? transcribe)({ model: STT_MODEL, audio: bytes, abortSignal: signal });
    return cleanTranscript(result.text ?? "") || undefined;
  } catch (error) {
    console.error("photon_voice transcribe failed", { bytes: bytes.length, error: String(error).slice(0, 300) });
    return undefined;
  }
}
