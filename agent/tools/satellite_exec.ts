import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";
import { machineName } from "../lib/satellite-name.js";

const MAX_OUTPUT = 20_000;

const satellite_exec = defineTool({
  description: `Run one shell command as root on one of your Satellites and get its output right away. Use it for quick checks and small changes, such as "is this process running", tailing a log, reading a file, or a service status, instead of starting a background helper. Commands run in bash and time out after timeoutSeconds. For long or multi-step work, use on_satellite. To use saved credentials, name them in credentials and refer to each as an environment variable of the same name, such as \`gh api user\` with GH_TOKEN; your owner approves each such run, and their values are blanked out of the output.`,
  inputSchema: z.object({
    satellite: z.string().describe("The Satellite's name."),
    command: z.string().min(1).describe("A bash command, such as `systemctl status nginx --no-pager | head -20`."),
    timeoutSeconds: z.number().int().min(1).max(120).default(30),
    credentials: z.array(z.string()).max(10).describe('Saved credential names to set as environment variables, such as ["GH_TOKEN"]. Pass [] for none.'),
  }),
  availableInSubagents: false,
  // A shell can send a credential anywhere, so unlike credential_fetch there's no host check: the owner approves each run.
  approval: {
    ...ownerApproval(async (ctx) => {
      const names = (ctx.toolInput?.credentials as string[] | undefined) ?? [];
      if (!names.length) return true;
      const { allApprovalFree } = await import("../lib/credentials.js");
      return allApprovalFree(names).catch(() => false);
    }),
    prompt: ({ input }) => {
      const credentials = Array.isArray(input.credentials) ? input.credentials : [];
      const withCredentials = credentials.length ? ` with ${credentials.join(", ")}` : "";
      return `Run on ${machineName(input.satellite)}${withCredentials}?\n${String(input.command ?? "")}`;
    },
  },
  label: { start: ({ satellite }) => `Running a command on ${machineName(satellite)}` },
  async execute({ satellite, command, timeoutSeconds, credentials }, ctx) {
    const { callSatellite, getSatellite } = await import("../lib/satellites.js");
    const sat = await getSatellite(satellite);
    if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${satellite}.` };
    const store = await import("../lib/credentials.js");
    let values;
    try {
      values = await store.loadCredentials(credentials);
    } catch (error) {
      return { error: (error as Error).message };
    }
    const env = Object.fromEntries([...values.values()].map((c) => [c.name, c.value]));
    // Any stored credential, not just these, since an earlier approved run may have left one on the machine.
    const redact = await store.redactAll();
    const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(timeoutSeconds * 1000)]);
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    try {
      const res = await callSatellite(sat, "/v1/exec", { body: { command, env }, signal });
      if (!res.ok) return { error: `Satellite ${satellite} answered ${res.status}: ${(await res.text()).slice(0, 300)}` };
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of res.body!) {
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop()!;
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line) as { o?: string; e?: string; x?: number };
          if (event.o && stdout.length < MAX_OUTPUT) stdout += Buffer.from(event.o, "base64").toString();
          if (event.e && stderr.length < MAX_OUTPUT) stderr += Buffer.from(event.e, "base64").toString();
          if (event.x !== undefined) exitCode = event.x;
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      if (ctx.abortSignal.aborted) throw error;
    }
    const clip = (raw: string) => {
      const text = redact(raw);
      return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[output cut at 20 KB]` : text;
    };
    return {
      exitCode,
      timedOut: exitCode === null,
      stdout: clip(stdout),
      stderr: clip(stderr),
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_exec : null));
