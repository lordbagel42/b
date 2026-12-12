import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner";
import routines from "../schedules/routines";

const routine_history = defineTool({
  description:
    'Inspect routines (display label, unique name, or "" for all). Includes estimated next local time, pause reason, task, destination and last five runs. ' +
    "Saved replies: routines/<display>/<execution id>.md. Use card for Slack controls in the owner DM. Test previews only; run invokes a REAL extra run, even if paused. " +
    "Retry resends a failed delivery without repeating work, or reruns a failed execution (may repeat effects). Only change on explicit request with the unique name and revision from inspect. Never bypass a stale or duplicate response with invoke.",
  inputSchema: z.object({
    display: z.string(),
    action: z.enum(["inspect", "card", "test", "pause", "resume", "run", "retry"]).default("inspect"),
    revision: z.string().optional(),
  }),
  availableInSubagents: false,
  async execute({ display, action, revision }, ctx) {
    const caller = ctx.session.auth.current;
    if (!isOwner(caller) || caller?.attributes.via) return { error: "Only the owner can manage routines directly." };
    const { schedules } = await import("eve/schedules");
    const { listRoutines, control } = await import("../lib/routine-control.js");
    const client = await schedules(routines);
    const matches = await listRoutines(client, display.trim());
    if (action === "inspect") return { routines: matches };
    if (matches.length !== 1) return { error: "Choose one routine by its unique name.", names: matches.map((r) => r.name) };
    const routine = matches[0];
    if (action === "test") {
      const issues: string[] = [];
      if (!routine.task && !routine.ability) issues.push("No stored task or ability to preview.");
      if (routine.ability) {
        const { all } = await import("../lib/abilities.js");
        const ability = (await all(ctx.abortSignal)).find((a) => a.slug === routine.ability);
        if (!ability?.run.length) issues.push(`No replayable ability: ${routine.ability}.`);
      }
      if (routine.state === "completed") issues.push("This one-time schedule has ended.");
      if (routine.state === "active" && !routine.nextRunLocal) issues.push("No future occurrence found.");
      return { previewOnly: true, issues, routine };
    }
    if (action === "card") {
      const { sendRoutineCard } = await import("../lib/routine-card.js");
      await sendRoutineCard(routine);
      return { postedToOwnerDM: true };
    }
    return control(client, routine, action, revision);
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? routine_history : null));
