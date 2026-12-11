import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const set_voice = defineTool({
  description:
    "Show or change the voice b uses when speaking on phone calls and through the room speaker: both the AI Gateway speech model id (model) and that model's voice id (voice_id). " +
    "Voice ids are model-specific, so pair a voice id with the model it belongs to. " +
    "For action \"show\", pass \"\" for model and voice_id. For action \"set\", the change takes effect on the next sentence spoken, with no deploy.",
  // All required: DeepSeek drops optional arguments. Pass "" for the ones that don't apply.
  inputSchema: z.object({
    action: z.enum(["show", "set"]).describe("\"show\" to read the current voice, \"set\" to change it."),
    model: z.string().describe("The AI Gateway speech model id for action set, or \"\" for action show."),
    voice_id: z.string().describe("That model's voice id for action set (voice ids are model-specific), or \"\" for action show."),
  }),
  async execute({ action, model, voice_id }) {
    const { currentVoice, setVoice } = await import("../lib/voice.js");
    const { TTS_MODEL, TTS_VOICE } = await import("../lib/voice-audio.js");
    if (action === "show") {
      const configured = await currentVoice();
      // currentVoice carries no timestamp, so show names the source and leaves updated_at out.
      // The set reply below is where updated_at is known.
      if (configured) return { model: configured.model, voice_id: configured.voiceId, source: "database" as const };
      return { model: TTS_MODEL, voice_id: TTS_VOICE, source: "built-in default" as const };
    }
    const saved = await setVoice({ model, voiceId: voice_id });
    return { ok: true, model: saved.model, voice_id: saved.voiceId, updated_at: saved.updatedAt.toISOString(), note: "the next sentence spoken uses it, no deploy" };
  },
});

// Owner-only: it changes how b sounds to everyone on a call.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? set_voice : null));
