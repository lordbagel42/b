import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const MAX_OUTPUT = 20_000;

const satellite_exec = defineTool({
  description: `Run one shell command as root on one of your Satellites and get its output right away. Use it for quick checks and small changes, such as "is this process running", tailing a log, reading a file, or a service status, instead of starting a background helper. Commands run in bash and time out after timeoutSeconds. For long or multi-step work, use on_satellite.`,
  inputSchema: z.object({
    satellite: z.string().describe("The Satellite's name."),
    command: z.string().min(1).describe("A bash command, such as `systemctl status nginx --no-pager | head -20`."),
    timeoutSeconds: z.number().int().min(1).max(120).default(30),
  }),
  availableInSubagents: false,
  label: { start: ({ satellite }) => `Running a command on ${satellite}` },
  async execute({ satellite, command, timeoutSeconds }, ctx) {
    const { callSatellite, getSatellite } = await import("../lib/satellites.js");
    const sat = await getSatellite(satellite);
    if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${satellite}.` };
    const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(timeoutSeconds * 1000)]);
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    try {
      const res = await callSatellite(sat, "/v1/exec", { body: { command }, signal });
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
    const clip = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[output cut at 20 KB]` : text);
    return {
      exitCode,
      timedOut: exitCode === null,
      stdout: clip(stdout),
      stderr: clip(stderr),
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_exec : null));
