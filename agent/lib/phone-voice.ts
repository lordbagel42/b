// The phone line's mouth.
//
// The ElevenLabs Conversational AI agent that answers calls speaks with a voice configured on
// ElevenLabs' side, not in this repo, so no code change here can change how b sounds on a call.
// This file is the checked-in record of what that agent should sound like, and applyPhoneVoice()
// pushes it back over the API: one command instead of a dashboard hunt, and a diff when it changes.
//
// The Custom LLM route in channels/voice.ts means ElevenLabs only supplies ears, mouth and turn
// taking, while the thinking, memory and tools come from this app. The voice is therefore pure
// personality. raygen asked for "Jarvis-y" (2026-12-10): British, dry, a bit formal. That is
// Daniel, a steady British broadcaster, held slightly more stable than default so the delivery
// stays even instead of theatrical.

export const PHONE_AGENT_ID = "agent_1101m9e8614vf0t8se3j3jafj6t5";

export type PhoneVoice = {
  /** ElevenLabs voice ID. */
  voiceId: string;
  /** ElevenLabs' name for it, for humans reading a diff. */
  name: string;
  /** Why this one, in one line. */
  note: string;
  /** TTS model family. turbo keeps time-to-first-audio low enough for a phone call. */
  modelId: string;
  /** Must match the telephony bridge: the line carries 8 kHz μ-law-ish PCM. */
  outputFormat: "pcm_8000" | "pcm_16000" | "pcm_22050" | "pcm_24000" | "pcm_44100" | "pcm_48000" | "ulaw_8000";
  /** 0..4; higher trades a little quality for lower latency. */
  optimizeStreamingLatency: 0 | 1 | 2 | 3 | 4;
  /** 0..1; higher is more even and less expressive. */
  stability: number;
  /** 0..1; how closely it hews to the reference voice. */
  similarityBoost: number;
  /** 1 is unaltered. */
  speed: number;
};

export const PHONE_VOICES = {
  // The default as of 2026-12-10.
  jarvis: {
    voiceId: "onwK4e9ZLuTAKqWW03F9",
    name: "Daniel - Steady Broadcaster",
    note: "British, formal, clipped. The closest thing to a butler off the shelf.",
    modelId: "eleven_v4_turbo",
    outputFormat: "pcm_8000",
    optimizeStreamingLatency: 3,
    stability: 0.55,
    similarityBoost: 0.8,
    speed: 1,
  },
  // Warmer and more avuncular than Daniel, still British.
  george: {
    voiceId: "JBFqnCBsd6RMkjVDRZzb",
    name: "George - Warm, Captivating Storyteller",
    note: "British and warm; a friendlier butler rather than a dry one.",
    modelId: "eleven_v4_turbo",
    outputFormat: "pcm_8000",
    optimizeStreamingLatency: 3,
    stability: 0.5,
    similarityBoost: 0.75,
    speed: 1,
  },
  // What the agent launched with on 2026-12-09, kept so switching back is one command.
  river: {
    voiceId: "SAz9YHcvj6GT2YYXdXww",
    name: "River - Relaxed, Neutral, Informative",
    note: "The original neutral American voice the agent launched with.",
    modelId: "eleven_v4_turbo",
    outputFormat: "pcm_8000",
    optimizeStreamingLatency: 3,
    stability: 0.5,
    similarityBoost: 0.75,
    speed: 1,
  },
} as const satisfies Record<string, PhoneVoice>;

export type PhoneVoiceName = keyof typeof PHONE_VOICES;

export const DEFAULT_PHONE_VOICE: PhoneVoiceName = "jarvis";

/** The PATCH body ElevenLabs expects, exported so it can be inspected without spending a call. */
export function phoneVoicePatch(voice: PhoneVoice) {
  return {
    conversation_config: {
      tts: {
        voice_id: voice.voiceId,
        model_id: voice.modelId,
        agent_output_audio_format: voice.outputFormat,
        optimize_streaming_latency: voice.optimizeStreamingLatency,
        stability: voice.stability,
        similarity_boost: voice.similarityBoost,
        speed: voice.speed,
      },
    },
  };
}

export type AppliedVoice = { voiceId: string; name?: string; modelId?: string; stability?: number };

/**
 * Push a voice onto the phone agent and read back what ElevenLabs actually stored.
 *
 * Needs ELEVENLABS_API_KEY in the environment (a Conversational AI scoped key is enough); the
 * agent's own MCP access is not available to code. Returns the stored TTS config so the caller can
 * check the setting took rather than trusting the request.
 */
export async function applyPhoneVoice(
  voice: PhoneVoiceName | PhoneVoice = DEFAULT_PHONE_VOICE,
  options: { agentId?: string; apiKey?: string; dryRun?: boolean; apiBase?: string } = {},
): Promise<{ dryRun: true; agentId: string; body: unknown } | { dryRun: false; agentId: string; voice: AppliedVoice }> {
  const preset = typeof voice === "string" ? PHONE_VOICES[voice] : voice;
  const agentId = options.agentId ?? PHONE_AGENT_ID;
  const body = phoneVoicePatch(preset);
  if (options.dryRun) return { dryRun: true, agentId, body };

  const apiKey = options.apiKey ?? process.env.ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY is not set; pass --dry-run to see the request instead");

  const apiBase = options.apiBase ?? "https://api.elevenlabs.io";
  const response = await fetch(`${apiBase}/v1/convai/agents/${agentId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "xi-api-key": apiKey },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`ElevenLabs rejected the voice change: ${response.status} ${await response.text()}`);

  const agent = (await response.json()) as { conversation_config?: { tts?: AppliedVoice } };
  const tts = agent.conversation_config?.tts;
  if (tts?.voiceId !== preset.voiceId) {
    throw new Error(`requested ${preset.voiceId} but ElevenLabs reports ${tts?.voiceId ?? "nothing"}`);
  }
  return { dryRun: false, agentId, voice: tts };
}
