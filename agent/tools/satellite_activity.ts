import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const satellite_activity = defineTool({
  description: `See what helpers have been doing on one of your Satellites: their newest commands, newest first, with whether each is still running, its exit code, how long it took, and the end of its output. Use it to check on an on_satellite job while it works, or to see what happened on a machine recently. Each command's helper is the on_satellite call that started it.`,
  inputSchema: z.object({
    satellite: z.string().describe("The Satellite's name."),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  availableInSubagents: false,
  label: { start: ({ satellite }) => `Checking activity on ${satellite}` },
  async execute({ satellite, limit }) {
    const { getSatellite, recentActivity } = await import("../lib/satellites/satellites.js");
    const sat = await getSatellite(satellite);
    if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${satellite}.` };
    const now = Date.now();
    const rows = await recentActivity(sat.id, limit);
    return {
      satellite: sat.name,
      commands: rows.map((r) => {
        const started = new Date(r.started_at).getTime();
        const ended = r.finished_at ? new Date(r.finished_at).getTime() : null;
        return {
          helper: r.call_id,
          command: r.command.length > 300 ? `${r.command.slice(0, 300)}…` : r.command,
          startedAt: new Date(started).toISOString(),
          running: ended === null,
          seconds: Math.round(((ended ?? now) - started) / 1000),
          exitCode: r.exit_code,
          outputTail: r.output_tail?.slice(-400) ?? null,
        };
      }),
    };
  },
});

export default defineDynamic((ctx) =>
  ctx.session.auth.current?.attributes.role === "owner" ? satellite_activity : null,
);
