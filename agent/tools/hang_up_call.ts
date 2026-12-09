import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { describeTarget, pbx, pbxConfigured, type Call } from "../lib/pbx.js";

// Ending a call only stops spending, so it needs no approval.
const hang_up_call = defineTool({
  description: "Hang up or cancel an outbound phone call you placed with start_call. Returns its final state.",
  inputSchema: z.object({
    call_id: z.string().min(1).describe("The call_id from start_call."),
  }),
  availableInSubagents: false,
  label: { start: () => "Hanging up" },
  async execute({ call_id }, ctx) {
    const call = await pbx<Call>("DELETE", `/v1/calls/${encodeURIComponent(call_id.trim())}`, undefined, ctx.abortSignal);
    if ("needsConfirmation" in call) return { error: "Unexpected reply from the PBX." };
    return "error" in call ? call : { ...call, target: describeTarget(call.target) };
  },
});

export default defineDynamic((ctx) =>
  pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? hang_up_call : null,
);
