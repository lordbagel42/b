import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { jobDescription, jobInput, runSatelliteJob } from "../lib/satellite-job.js";
import { machineName } from "../lib/satellite-name.js";
import { commandName } from "../lib/satellite-card.js";

// Runs as a task, so b keeps talking while the job runs and hears back when it ends.
const satellite_job = defineWorkflowTool({
  description: jobDescription,
  inputSchema: jobInput,
  availableInSubagents: false,
  label: { start: ({ satellite, command }) => `Job on ${machineName(satellite)}: ${commandName(command)}` },
  task: runSatelliteJob,
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_job : null));
