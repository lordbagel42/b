// A one-shot listening test for a new phone and room-speaker voice (agent/schedules/voice-trial.ts).
// It speaks one line with each candidate model on the AI Gateway, stores the WAVs in Blob, and DMs
// the owner the files with a line each. Nothing is applied: set_voice is how the owner picks one.
import { db as open } from "./db.js";
import { speak, wavFromPcm } from "./voice-audio.js";

// Each candidate is verified to exist in the AI Gateway. Edit this list freely; the trial only reads it.
export const VOICE_CANDIDATES = [
  {
    label: "grok",
    model: "spacexai/grok-tts",
    voiceId: "eve",
    why: "Grok TTS, built for phone audio, 5 voices, supports wav",
    price: "$0.000015 per character on the gateway, about a cent a minute of speech",
  },
  {
    label: "gemini",
    model: "google/gemini-3.8-flash-tts",
    voiceId: "Kore",
    why: "Gemini Flash TTS, prebuilt voice names, case-sensitive, wav by default",
    price: "$0.000009 per audio output token, roughly 1.3 cents a minute of speech",
  },
  {
    label: "voxtral",
    model: "mistral/voxtral-mini-tts-3",
    voiceId: "voice_478",
    why: "Mistral Voxtral 3, preset voice ids like voice_478 (Sheila, en-US), supports wav",
    price: "$0.000016 per character, about 1.6 cents per 1,000 characters",
  },
];

export const TRIAL_LINE = "hey, it's b. i can hear you fine, so what's up? this is what i sound like now.";

export const TRIAL_AT = "2026-12-11T15:00:00Z";
export const TRIAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** True only inside the window from TRIAL_AT, and only if the trial has not already run. */
export function trialDue(now: Date, alreadyRan: boolean): boolean {
  const at = Date.parse(TRIAL_AT);
  const time = now.getTime();
  return !alreadyRan && time >= at && time < at + TRIAL_WINDOW_MS;
}

export type VoiceTrialCandidateResult = {
  label: string;
  model: string;
  voiceId: string;
  why: string;
  price: string;
  ok: boolean;
  bytes: number;
  path?: string;
  error?: string;
};

const MARKER_SCHEMA = `create table if not exists b_voice_trial (id int primary key default 1 check (id = 1), ran_at timestamptz not null default now());`;

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replaceAll("\u2014", "-").slice(0, 500);
}

export async function runVoiceTrial() {
  // Outside the window this is a date check and nothing else: no DB call, no model call.
  if (!trialDue(new Date(), false)) return { skipped: "outside the 2026-12-11T15:00Z window" };

  const db = await open("voice-trial", MARKER_SCHEMA);
  const marked = await db.query(`select ran_at from b_voice_trial where id = 1`);
  if (marked.rows.length) return { skipped: "already ran" };

  const { put } = await import("@vercel/blob");
  const candidates: VoiceTrialCandidateResult[] = [];
  const files: { data: Buffer; filename: string }[] = [];

  for (const candidate of VOICE_CANDIDATES) {
    const result: VoiceTrialCandidateResult = { ...candidate, ok: false, bytes: 0 };
    candidates.push(result);
    try {
      const pcm = await speak(TRIAL_LINE, 8000, undefined, { model: candidate.model, voiceId: candidate.voiceId });
      const wav = Buffer.from(wavFromPcm(pcm, 8000));
      const blob = await put(`voice-trial/2026-12-11/${candidate.label}.wav`, wav, {
        access: "private",
        contentType: "audio/wav",
        addRandomSuffix: false,
        allowOverwrite: true,
      });
      result.ok = true;
      result.bytes = wav.length;
      result.path = blob.pathname;
      files.push({ data: wav, filename: `${candidate.label}.wav` });
    } catch (error) {
      // One bad candidate must not hide the other two, so record it and keep going.
      result.error = errorText(error);
    }
  }

  const lines = candidates.map((candidate) =>
    candidate.ok
      ? `- ${candidate.label}: model ${candidate.model}, voice ${candidate.voiceId}, price: ${candidate.price}, ${candidate.bytes} bytes, blob ${candidate.path}. why: ${candidate.why}`
      : `- ${candidate.label}: model ${candidate.model}, voice ${candidate.voiceId}, price: ${candidate.price}, failed: ${candidate.error}`,
  );
  const text = [
    "voice trial: what b could sound like on the phone and the room speaker. nothing was applied.",
    "the files are 8 kHz because that is the rate the phone line uses, so they sound like the call does rather than a hi-fi recording.",
    `i said this line in each one: "${TRIAL_LINE}"`,
    "",
    ...lines,
    "",
    "which to keep? tell me a label here, or a model and voice id, and set_voice is how it gets applied. nothing changes until you pick one.",
    "other voices you can ask for instead: grok ara, leo, rex, or sal. gemini Puck or Charon. voxtral voice_485 (Rob).",
  ].join("\n");

  const { ownerSlackId } = await import("./owner.js");
  const { slackBot } = await import("./slack-bot.js");
  const { post } = await import("./outbound.js");
  const dm = await (await slackBot()).openDM(ownerSlackId!);
  await post("slack", dm.id, text, files);

  // Marked even when some candidates failed, so the quarter-hour schedule never sends this twice.
  await db.query(`insert into b_voice_trial (id) values (1) on conflict (id) do nothing`);

  return { candidates };
}
