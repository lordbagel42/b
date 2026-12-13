import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwnerNumber, ownerApproval } from "../lib/owner.js";
import { FLOWS, describeTarget, isOwnPhone, parseTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

const start_call = defineTool({
  description:
    "Place a real outbound phone call through your owner's PBX. It rings a real phone and costs money, so only call when they ask. " +
    'flow decides what happens when they answer: "ring" just rings the phone, "b-voice" puts you on the line, ' +
    '"codex-voice" puts their Codex voice agent on, and "ha-voice" puts their Home Assistant voice assistant on. ' +
    "Returns a call_id; check on it with get_call and end it with hang_up_call. " +
    "Your owner can also reach you from their desk phone by dialing extension 222, which puts them straight on the line with you.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    to: z
      .string()
      .min(1)
      .describe(
        'Who to call: "desk phone" (their Cisco IP phone, extension 6738), "me" or "my cell" for their own mobile, a PBX extension such as 6738, a phone number such as 208 555 0123 or +442071234567, or a SEP device name.',
      ),
    flow: z.enum(FLOWS).describe('What answers the call. Use "ring" when they only want a phone to ring.'),
    timeout_s: z.number().int().min(5).max(120).default(30).describe("Seconds to ring before giving up, 30 unless asked."),
    message: z
      .string()
      .default("")
      .describe(
        'With flow "b-voice": greeting to attempt on pickup, such as "Hey, the deploy is live." Without a verified bridge match or with "", just say hey.',
      ),
  }),
  availableInSubagents: false,
  approval: {
    // Ringing one of their own desk phones or calling one of their own phone numbers runs freely: both
    // are harmless and they ask for it by voice, where approvals can't be given; numbers belonging to
    // anyone else still need their tap.
    ...ownerApproval((ctx) => {
      const target = parseTarget(String((ctx.toolInput as { to?: unknown } | undefined)?.to ?? ""));
      return (
        "type" in target &&
        ((target.type === "sccp" && isOwnPhone(target.device)) || (target.type === "pstn" && isOwnerNumber(target.number)))
      );
    }),
    prompt: ({ input }) => {
      const target = parseTarget(input.to);
      // Name the exact number: this tap is the owner's confirmation for non-owner targets too.
      return `Call ${"error" in target ? input.to : describeTarget(target)} (${input.flow}, rings up to ${input.timeout_s}s)?`;
    },
  },
  label: { start: ({ to }) => `Calling ${to}` },
  async execute({ to, flow, timeout_s, message }, ctx) {
    const target = parseTarget(to);
    if ("error" in target) return target;
    // Who asked comes from the channel's trusted auth, never from the model.
    const caller = ctx.session.auth.current;
    const requested_by = {
      agent: "b",
      channel: String(caller?.attributes.via ?? caller?.authenticator ?? "unknown"),
      ...(caller?.principalId && { user: caller.principalId }),
    };
    const body = { target, flow, timeout_s, requested_by };
    let call = await pbx<Call>("POST", "/v1/calls", body, ctx.abortSignal);
    // Calls to numbers that aren't the owner's need their confirmation. They already approved this exact
    // target before execute ran (see approval above), so answer the 409 with the token it carries,
    // once. The token never passes through the model. If the PBX would dial something other than
    // what they approved, or the token was stale and it asks again, stop instead.
    if ("needsConfirmation" in call) {
      const approved = target.type === "pstn" ? target.number : null;
      if (call.dial !== approved) {
        return {
          started: false,
          error: `The PBX wants to dial ${call.dial}, which isn't the number your owner approved. Nothing was dialed.`,
        };
      }
      call = await pbx<Call>(
        "POST",
        "/v1/calls",
        { ...body, confirmation: { token: call.token, confirmed_by: "raygen" } },
        ctx.abortSignal,
      );
      if ("needsConfirmation" in call) {
        return {
          started: false,
          error: `The PBX didn't accept the confirmation for ${call.dial} (it may have expired). Nothing was dialed; ask your owner again.`,
        };
      }
    }
    if ("error" in call) return { started: false, error: call.error };
    const opening = message?.trim();
    let greeting: string | undefined;
    if (flow === "b-voice" && opening) {
      // The PBX already accepted the call. A storage failure must not invite another dial.
      const queued = await import("../lib/call-ends.js")
        .then(({ leaveOpening }) => leaveOpening(call, opening, ctx.session.id, timeout_s))
        .catch(() => false);
      greeting = queued
        ? "Queued only for a matching bridge; delivery is not confirmed."
        : "Custom greeting unavailable; the line will just say hey.";
    }
    return {
      started: true,
      call_id: call.call_id,
      state: call.state,
      to: describeTarget(call.target),
      flow: call.flow,
      ...(greeting && { greeting }),
    };
  },
});

export default defineDynamic((ctx) => (pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? start_call : null));
