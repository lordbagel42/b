import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { privateOwner } from "../lib/routines/commitments.js";
import { ownerApproval } from "../lib/owner.js";
import { modes, sources } from "../lib/routines/notifications.js";

const notifications = defineTool({
  description:
    "Owner's personal notification settings. List current preferences; only set or acknowledge on explicit request. Immediate restores normal delivery; briefing holds summaries for the commitments inbox; failure_only suppresses successes; silent suppresses all notices; escalate keeps normal delivery and sends one generic Slack DM reminder after the requested delay unless acknowledged here. Only when the owner explicitly requests phone calls, escalate_phone uses a real call to their configured cell instead of the Slack reminder, at most once an hour. Changing a rule clears its pending notices. Acknowledge one notice by source and eventId, never an approval or the underlying work.",
  inputSchema: z.object({
    action: z.enum(["list", "set", "acknowledge"]),
    source: z.enum(sources).optional(),
    mode: z.enum(modes).optional(),
    minutes: z.number().int().min(15).max(10080).optional(),
    eventId: z.string().min(1).optional(),
  }),
  availableInSubagents: false,
  approval: {
    ...ownerApproval((ctx) => ctx.toolInput?.action === "list"),
    prompt: ({ input }) => {
      if (input.action === "acknowledge") return `Acknowledge this ${input.source} notice and cancel its pending reminder?`;
      if (input.mode === "escalate_phone") {
        return `Enable ongoing real phone calls to your configured cell for ${input.source} updates you haven't acknowledged after ${input.minutes} minutes? Normal delivery stays on. Instead of a Slack reminder, b will ring for up to 20 seconds and try to give a generic voice reminder. One call per batch, at most once an hour across all sources, until you change this setting. Calls may cost money.`;
      }
      if (input.mode === "escalate")
        return `Enable Slack DM reminders for ${input.source} updates not acknowledged after ${input.minutes} minutes? No phone calls.`;
      return `Set ${input.source} notifications to ${input.mode}? Changing this setting cancels pending reminders for this source.`;
    },
  },
  async execute(input, ctx) {
    if (!privateOwner(ctx)) return { error: "Private owner chat only." };
    const lib = await import("../lib/routines/notifications.js");
    if (input.action === "list") return lib.preferences();
    if (!input.source) return { error: "Choose a source." };
    if (input.action === "acknowledge")
      return input.eventId ? lib.acknowledge(input.source, input.eventId) : { error: "Specify the notice eventId." };
    if (!input.mode) return { error: "Choose a mode." };
    return lib.setPreference(input.source, input.mode, input.minutes);
  },
});

export default defineDynamic((ctx) => (privateOwner(ctx) ? notifications : null));
