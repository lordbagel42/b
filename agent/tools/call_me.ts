import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";
import { describeTarget, parseTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

// The fast path for "call me". start_call is the general tool, but it is the wrong shape for the
// thing that actually happens: the owner says "call me" and wants a phone ringing, not a decision.
//   - no approval tap: his own phones and the numbers in CALL_ME_NUMBERS ring immediately, so the
//     call lands in the same turn instead of waiting for him to approve a call he just asked for.
//     Anything else keeps the approval gate, because that is a call to someone who didn't ask.
//   - no flow choice: b-voice, which is b on the line, the only flow that is ever wanted here.
//   - ringing is not answering: this returns as soon as the PBX accepts the originate, not when the
//     call ends, so it never sits waiting on a phone.
const OWN_PHONES = ["+12089143391"];

function ownNumbers(): string[] {
  return (process.env.CALL_ME_NUMBERS ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((n) => parseTarget(n))
    .map((t) => ("error" in t || t.type !== "pstn" ? "" : t.number))
    .concat(OWN_PHONES)
    .filter(Boolean);
}

function isOwn(target: { type: string; number?: string; device?: string }): boolean {
  if (target.type !== "pstn") return true; // a phone on his PBX is his
  return ownNumbers().includes(target.number!);
}

const call_me = defineTool({
  description:
    "Call a phone right now, with b on the line. Use this the moment your owner says \"call me\" or asks you to ring a phone. " +
    'Defaults to his desk phone; pass "mobile" for his cell. Returns as soon as the phone is ringing (call_id), it does not wait for an answer.',
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    phone: z
      .string()
      .min(1)
      .describe('Which phone: "" or "desk" for the desk phone, "mobile" for his cell, or a number / SEP device name.'),
    timeout_s: z.number().int().min(5).max(120).default(30).describe("Seconds to ring before giving up, 30 unless asked."),
  }),
  availableInSubagents: false,
  approval: {
    ...ownerApproval((ctx) => {
      const phone = (ctx.toolInput as { phone?: string } | undefined)?.phone;
      const target = parseTarget(phone?.trim() || "desk");
      return !("error" in target) && isOwn(target);
    }),
    prompt: ({ input }) => {
      const target = parseTarget(input.phone || "desk");
      return `Call ${"error" in target ? input.phone : describeTarget(target)}?`;
    },
  },
  label: { start: ({ phone }) => `Calling ${phone || "the desk phone"}` },
  async execute({ phone, timeout_s }, ctx) {
    const target = parseTarget(phone?.trim() || "desk");
    if ("error" in target) return target;
    const caller = ctx.session.auth.current;
    const body = {
      target,
      flow: "b-voice",
      timeout_s,
      requested_by: {
        agent: "b",
        channel: String(caller?.attributes.via ?? caller?.authenticator ?? "unknown"),
        ...(caller?.principalId && { user: caller.principalId }),
      },
    };
    let call = await pbx<Call>("POST", "/v1/calls", body, ctx.abortSignal);
    if ("needsConfirmation" in call) {
      const approved = target.type === "pstn" ? target.number : null;
      if (call.dial !== approved) {
        return { started: false, error: `The PBX wants to dial ${call.dial}, which isn't the number approved. Nothing was dialed.` };
      }
      call = await pbx<Call>("POST", "/v1/calls", { ...body, confirmation: { token: call.token, confirmed_by: "raygen" } }, ctx.abortSignal);
      if ("needsConfirmation" in call) {
        return { started: false, error: `The PBX didn't accept the confirmation for ${call.dial}. Nothing was dialed.` };
      }
    }
    if ("error" in call) return { started: false, error: call.error };
    return { ringing: true, call_id: call.call_id, state: call.state, to: describeTarget(call.target) };
  },
});

export default defineDynamic((ctx) =>
  pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? call_me : null,
);
