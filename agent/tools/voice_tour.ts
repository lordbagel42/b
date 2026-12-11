import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";
import { parseTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

// A voice's spoken name comes from Fish's public model page. Any failure (bad id, slow, down)
// just means the tour announces that voice by number, so a lookup can never fail the tour.
async function fishTitle(voiceId: string): Promise<string> {
  try {
    const res = await fetch(`https://api.fish.audio/model/${encodeURIComponent(voiceId)}`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return "";
    const data = (await res.json()) as { title?: unknown };
    return typeof data.title === "string" ? data.title.trim() : "";
  } catch {
    return "";
  }
}

function wavName(label: string): string {
  const clean = label.trim().replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${clean || "voice"}.wav`;
}

const voice_tour = defineTool({
  description:
    "Play a voice tour on one phone call to your owner: each voice says the sentence in turn on the fish-audio/s3-pro model, " +
    "then the voice currently configured goes last. One call, each voice in turn, the one they have now last, nothing switched: " +
    "this only plays the voices on that call and never changes the configured voice. If the call cannot be placed, the same lines arrive as WAV files in a Slack DM instead.",
  // All required: DeepSeek drops optional arguments. Pass "" for the ones that do not apply.
  inputSchema: z.object({
    voices: z
      .string()
      .describe('Comma or space separated Fish voice model ids to hear, in order. "" for the five presets (Sarah, Polo, Selene, Adrian, Ethan).'),
    text: z.string().describe('The sentence each voice says. "" for the default: "hey, it\'s b. i can hear you fine, so what\'s up?"'),
  }),
  availableInSubagents: false,
  // Approval runs freely: this only ever dials the owner's own number (parseTarget("me") below).
  approval: ownerApproval(() => true),
  label: { start: () => "Starting a voice tour" },
  async execute({ voices, text }, ctx) {
    const { TOUR_VOICES, buildTour, queueTour, takeTour, tourText } = await import("../lib/voice-tour.js");
    const { currentVoice } = await import("../lib/voice.js");

    const requested = voices
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean);
    const ids = requested.length ? requested : TOUR_VOICES.map((v) => v.voiceId);
    const tourVoices: { label?: string; voiceId: string }[] = [];
    for (const voiceId of ids) {
      const preset = TOUR_VOICES.find((v) => v.voiceId === voiceId);
      const label = preset?.label ?? (await fishTitle(voiceId));
      tourVoices.push(label ? { label, voiceId } : { voiceId });
    }
    const names = tourVoices.map((v, i) => v.label ?? `voice ${i + 1}`);
    const lines = buildTour({ voices: tourVoices, sentence: text, current: await currentVoice() });

    let reason: string | null = pbxConfigured() ? null : "the PBX is not configured, so no call was placed";
    if (!reason) {
      try {
        await queueTour(lines, ctx.session.id);
      } catch (error) {
        reason = `the tour script could not be queued: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (!reason) {
      const target = parseTarget("me");
      if ("error" in target) {
        reason = target.error;
      } else {
        // Who asked comes from the channel's trusted auth, never from the model (as in start_call).
        const caller = ctx.session.auth.current;
        const requested_by = {
          agent: "b",
          channel: String(caller?.attributes.via ?? caller?.authenticator ?? "unknown"),
          ...(caller?.principalId && { user: caller.principalId }),
        };
        const body = { target, flow: "b-voice", timeout_s: 30, requested_by };
        let call = await pbx<Call>("POST", "/v1/calls", body, ctx.abortSignal);
        // As in start_call: answer a confirmation request once, only for the exact number being
        // dialed here. The tour only ever dials the owner's own number, so this should not fire.
        if ("needsConfirmation" in call) {
          const approved = target.type === "pstn" ? target.number : null;
          if (call.dial !== approved) {
            reason = `The PBX wants to dial ${call.dial}, which is not the number your owner approved. Nothing was dialed.`;
          } else {
            call = await pbx<Call>(
              "POST",
              "/v1/calls",
              { ...body, confirmation: { token: call.token, confirmed_by: "raygen" } },
              ctx.abortSignal,
            );
            if ("needsConfirmation" in call) {
              reason = `The PBX did not accept the confirmation for ${call.dial} (it may have expired). Nothing was dialed.`;
            }
          }
        }
        if (!reason && "error" in call) reason = call.error;
        if (!reason && "call_id" in call) {
          return { called: true, call_id: call.call_id, voices: tourVoices.map((v, i) => ({ label: names[i], voiceId: v.voiceId })) };
        }
        reason ??= "the PBX did not place the call";
      }
    }

    // Consume the queued script so a failed dial cannot play the tour on the owner's next inbound call.
    await takeTour().catch(() => undefined);

    // No call: send the same lines as files, so the owner can still hear the voices.
    const { speak, wavFromPcm } = await import("../lib/voice-audio.js");
    const files: { data: Buffer; filename: string }[] = [];
    const notes: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const label = names[i] ?? "current";
      try {
        const pcm = await speak(tourText(line), 8000, undefined, { model: line.model, voiceId: line.voiceId });
        files.push({ data: Buffer.from(wavFromPcm(pcm, 8000)), filename: wavName(label) });
        notes.push(`- ${label}: "${tourText(line)}" (${line.model}, ${line.voiceId})`);
      } catch (error) {
        // One bad voice must not lose the rest of the tour.
        notes.push(`- ${label}: failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const { ownerSlackId } = await import("../lib/owner.js");
    const { slackBot } = await import("../lib/slack-bot.js");
    const { post } = await import("../lib/outbound.js");
    const dm = await (await slackBot()).openDM(ownerSlackId!);
    const dmText = [
      `voice tour by file instead of one call. reason: ${reason}`,
      "nothing was switched. the last file is the voice you have now.",
      "",
      ...notes,
      "",
      "tell me which one to keep, and set_voice is how it gets switched.",
    ].join("\n");
    await post("slack", dm.id, dmText, files);
    return { called: false, reason, files: files.map((f) => f.filename) };
  },
});

// Owner-only: it dials the owner's phone, even though only their own number is ever dialed.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? voice_tour : null));
