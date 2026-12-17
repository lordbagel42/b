// Long jobs on Satellites. The Satellite runs the job detached and POSTs a Workflow webhook when it exits,
// so the waiting session holds no compute however long the job takes.
import { createWebhook, sleep } from "eve/workflow";
import { z } from "zod";

export const jobInput = z.object({
  satellite: z.string().describe("The Satellite's name."),
  command: z.string().min(1).describe("Bash script to run as root."),
  cwd: z.string().optional().describe("Absolute working directory. Defaults to the job's own directory."),
});

export const jobDescription = `Run a long command on one of your Satellites as a durable job: builds, installs, downloads, scans, test suites, anything that could outlive a normal command, for minutes or days. The job keeps running even if you or the Satellite's daemon restart, and you get its exit code and the last 16 KB of stdout and stderr when it ends. Full logs stay in the job's directory on the Satellite.`;

type JobResult =
  | { error: string }
  | {
      satellite: string;
      id: string;
      dir: string;
      exitCode: number | null;
      startedAt: string | null;
      endedAt: string | null;
      stdout: string;
      stderr: string;
      stdoutBytes: number;
      stderrBytes: number;
    };

// A Satellite can be offline for a while without the job being lost, so the wait rides out failed
// checks. A day of them in a row (one every 15 minutes) means nobody will ever hear from it.
const MAX_UNREACHABLE = 96;

export async function runSatelliteJob(input: z.infer<typeof jobInput>): Promise<JobResult> {
  "use workflow";
  const done = createWebhook();
  const job = await startJob(input, done.url);
  if ("error" in job) return job;
  let notified = false;
  let unreachable = 0;
  for (;;) {
    // Once the webhook resolves, racing it again would spin if the status request failed.
    if (notified) await sleep("15m");
    else notified = await Promise.race([done.then(() => true), sleep("15m").then(() => false)]);
    const status = await jobStatus(job.satelliteId, job.id);
    if (status === "unreachable") {
      if (++unreachable < MAX_UNREACHABLE) continue;
      return { error: `Satellite ${input.satellite} hasn't answered about job ${job.id} for a day. The job may still be running there.` };
    }
    unreachable = 0;
    if ("error" in status || !status.running) return status;
  }
}

async function startJob(
  input: z.infer<typeof jobInput>,
  callback: string,
): Promise<{ error: string } | { id: string; satelliteId: string }> {
  "use step";
  const { callSatellite, getSatellite } = await import("./satellites.js");
  const sat = await getSatellite(input.satellite);
  if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${input.satellite}.` };
  const res = await callSatellite(sat, "/v1/jobs", {
    body: { command: input.command, cwd: input.cwd, callback },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return { error: `Satellite ${sat.name} couldn't start the job (${res.status}): ${(await res.text()).slice(0, 300)}` };
  const { id } = (await res.json()) as { id: string };
  return { id, satelliteId: sat.id };
}

async function jobStatus(satellite: string, id: string): Promise<(JobResult & { running?: boolean }) | "unreachable"> {
  "use step";
  const { callSatellite, getSatellite } = await import("./satellites.js");
  const sat = await getSatellite(satellite);
  if (!sat || sat.status !== "paired") return { error: `Satellite ${satellite} is no longer paired.` };
  const res = await callSatellite(sat, "/v1/jobs/status", { body: { id }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  // The Satellite answered and has no such job: its folder is gone, so waiting longer changes nothing.
  if (res?.status === 404) return { error: `Satellite ${sat.name} has no record of job ${id}; its folder is gone.` };
  // A Satellite that's briefly offline shouldn't end the wait; the next check tries again.
  if (!res?.ok) return "unreachable";
  const { running, ...status } = (await res.json()) as any;
  return { ...status, satellite: sat.name, running };
}
