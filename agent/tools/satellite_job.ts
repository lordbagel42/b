import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { jobDescription, jobInput, runSatelliteJob } from "../lib/satellite-job.js";

// Runs as a task, so b keeps talking while the job runs and hears back when it ends.
const satellite_job = defineWorkflowTool({
  description: jobDescription,
  inputSchema: jobInput,
  availableInSubagents: false,
  task: runSatelliteJob,
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_job : null));
