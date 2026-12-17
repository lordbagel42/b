import { defineWorkflowTool } from "eve/tools";
import { jobDescription, jobInput, runSatelliteJob } from "../../../lib/satellites/satellite-job.js";

// The helper waits for the job durably, holding no compute, then carries on with its task.
export default defineWorkflowTool({
  description: `${jobDescription} Use it instead of bash for anything that might take more than a couple of minutes, on the Satellite you're working on.`,
  inputSchema: jobInput,
  execute: runSatelliteJob,
});
