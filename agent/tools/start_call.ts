import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";
import { FLOWS, describeTarget, parseTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

const start_call = defineTool({
  description:
    "Place a real outbound phone call through your owner's PBX. It rings a real phone and costs money, so only call when he asks. " +
    'flow decides what happens when they answer: "ring" just rings the phone, "b-voice" puts you on the line, ' +
    '"codex-voice" puts his Codex voice agent on, and "ha-voice" puts his Home Assistant voice assistant on. ' +
    "Returns a call_id; check on it with get_call and end it with hang_up_call.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    to: z.string().min(1).describe('Who to call: "desk phone", a phone number such as 208 555 0123 or +442071234567, or a SEP device name.'),
    flow: z.enum(FLOWS).describe('What answers the call. Use "ring" when he only wants a phone to ring.'),
    timeout_s: z.number().int().min(5).max(120).default(30).describe("Seconds to ring before giving up, 30 unless asked."),
  }),
  availableInSubagents: false,
  approval: {
    ...ownerApproval(),
    prompt: ({ input }) => {
      const target = parseTarget(input.to);
      return `Call ${"error" in target ? input.to : describeTarget(target)} (${input.flow}, rings up to ${input.timeout_s}s)?`;
    },
  },
  label: { start: ({ to }) => `Calling ${to}` },
  async execute({ to, flow, timeout_s }, ctx) {
    const target = parseTarget(to);
    if ("error" in target) return target;
    // Who asked comes from the channel's trusted auth, never from the model.
    const caller = ctx.session.auth.current;
    const requested_by = {
      agent: "b",
      channel: String(caller?.attributes.via ?? caller?.authenticator ?? "unknown"),
      ...(caller?.principalId && { user: caller.principalId }),
    };
    const call = await pbx<Call>("POST", "/v1/calls", { target, flow, timeout_s, requested_by }, ctx.abortSignal);
    if ("error" in call) return { started: false, error: call.error };
    return { started: true, call_id: call.call_id, state: call.state, to: describeTarget(call.target), flow: call.flow };
  },
});

export default defineDynamic((ctx) =>
  pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? start_call : null,
);
