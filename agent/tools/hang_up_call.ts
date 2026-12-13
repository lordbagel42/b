import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { describeTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

// Ending a call only stops spending, so it needs no approval.
const hang_up_call = defineTool({
  description:
    'Hang up a phone call: "current" ends the call you are on right now (say a short goodbye in the same reply; the line drops ' +
    "once you've said it), or a call_id from start_call cancels a call you placed from somewhere else. Returns its final state.",
  inputSchema: z.object({
    call_id: z.string().min(1).describe('"current" for the call you\'re on, or the call_id from start_call.'),
  }),
  availableInSubagents: false,
  label: { start: () => "Hanging up" },
  async execute({ call_id }, ctx) {
    // The phone line itself watches for this call and closes once b's words are spoken
    // (channels/voice-stream.ts); the PBX bridge then hangs up.
    if (call_id.trim().toLowerCase() === "current") {
      if (ctx.session.auth.current?.attributes.via !== "voice") return { error: "You aren't on a call right now." };
      return { hangingUp: true, note: "The line drops as soon as you finish speaking this reply." };
    }
    const call = await pbx<Call>("DELETE", `/v1/calls/${encodeURIComponent(call_id.trim())}`, undefined, ctx.abortSignal);
    if ("needsConfirmation" in call) return { error: "Unexpected reply from the PBX." };
    if ("error" in call) return call;
    if (call.flow === "b-voice") {
      await import("../lib/call-ends.js")
        .then(({ discardOpening }) => discardOpening(call_id.trim()))
        .catch(() => console.error("Failed to discard canceled call greeting"));
    }
    return { ...call, target: describeTarget(call.target) };
  },
});

export default defineDynamic((ctx) => (pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? hang_up_call : null));
