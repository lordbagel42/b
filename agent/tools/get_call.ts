import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { describeTarget, pbx, pbxConfigured, type Call } from "../lib/voice/pbx.js";

const summarize = (call: Call) => ({ ...call, target: describeTarget(call.target) });

const get_call = defineTool({
  description:
    "Check on an outbound phone call you placed with start_call: queued, ringing, answered, completed, failed, busy, " +
    'no_answer, or canceled, with timing and the hangup cause. Pass call_id "" to list recent calls instead.',
  inputSchema: z.object({
    call_id: z.string().describe('The call_id from start_call, or "" for recent calls.'),
  }),
  availableInSubagents: false,
  label: { start: () => "Checking the call" },
  async execute({ call_id }, ctx) {
    if (!call_id.trim()) {
      const recent = await pbx<{ calls: Call[] }>("GET", "/v1/calls", undefined, ctx.abortSignal);
      if ("error" in recent) return recent;
      if ("needsConfirmation" in recent) return { error: "Unexpected reply from the PBX." };
      return { calls: recent.calls.map(summarize) };
    }
    const call = await pbx<Call>("GET", `/v1/calls/${encodeURIComponent(call_id.trim())}`, undefined, ctx.abortSignal);
    if ("needsConfirmation" in call) return { error: "Unexpected reply from the PBX." };
    return "error" in call ? call : summarize(call);
  },
});

export default defineDynamic((ctx) =>
  pbxConfigured() && ctx.session.auth.current?.attributes.role === "owner" ? get_call : null,
);
