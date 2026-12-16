import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { jobDescription, jobInput, runSatelliteJob } from "../lib/satellites/satellite-job.js";
import { machineName } from "../lib/satellites/satellite-name.js";
import { commandName } from "../lib/satellites/satellite-activity.js";

// Runs as a task, so b keeps talking while the job runs and hears back when it ends.
const satellite_job = defineWorkflowTool({
  description: jobDescription,
  inputSchema: jobInput.extend({
    purpose: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe(
        "Complete “I’m …” for the private Slack card, e.g. “rebuilding the firmware”. Name the goal without commands, paths, secrets or punctuation.",
      ),
  }),
  availableInSubagents: false,
  label: { start: ({ satellite, command }) => `Job on ${machineName(satellite)}: ${commandName(command)}` },
  task: runSatelliteJob,
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_job : null));
