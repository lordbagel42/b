import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { describeTarget, pbx, pbxConfigured, type Call } from "../lib/voice/pbx.js";

// Ending a call only stops spending, so it needs no approval.
const hang_up_call = defineTool({
  description: "Cancel a separate phone call you placed with start_call. Returns its final state.",
  inputSchema: z.object({
    call_id: z.string().min(1).describe("The call_id from start_call."),
  }),
  availableInSubagents: false,
  label: { start: () => "Hanging up" },
  async execute({ call_id }, ctx) {
    if (call_id.trim().toLowerCase() === "current") {
      return { error: "The caller controls when to hang up. They can say 'hang up' to end the call." };
    }
    const call = await pbx<Call>("DELETE", `/v1/calls/${encodeURIComponent(call_id.trim())}`, undefined, ctx.abortSignal);
    if ("needsConfirmation" in call) return { error: "Unexpected reply from the PBX." };
    if ("error" in call) return call;
    if (call.flow === "b-voice") {
      await import("../lib/voice/call-ends.js")
        .then(({ discardOpening }) => discardOpening(call_id.trim()))
        .catch(() => console.error("Failed to discard canceled call greeting"));
    }
    return { ...call, target: describeTarget(call.target) };
  },
});

export default defineDynamic((ctx) => {
  const auth = ctx.session.auth.current?.attributes;
  // An outbound call also has a real PBX ID. Only the caller can end it from this line.
  return pbxConfigured() && auth?.role === "owner" && auth.device !== "phone" ? hang_up_call : null;
});
