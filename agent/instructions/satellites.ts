import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/models/turn-clock.js";

// Tells b which Satellites it has, in the owner's sessions only.
export default defineDynamic(async (ctx) => {
  if (ctx.session.auth.current?.attributes.role !== "owner") return null;
  const list = await ctx.memo(ctx.turn?.id ?? null, async () => {
    const { listSatellites } = await import("../lib/satellites/satellites.js");
    const sats = await listSatellites();
    if (!sats.length) return "None yet.";
    return sats
      .map(
        (s) =>
          `- ${s.name}: ${s.info.hostname}, ${s.info.arch}, networks ${s.info.subnets.join(", ") || "none"}${s.info.docker ? ", docker" : ""}${s.info.labels.length ? `, labels ${s.info.labels.join(", ")}` : ""}`,
      )
      .join("\n");
  });
  mark(ctx.session.id, ctx.turn?.id, "satellites");
  return defineInstructions({
    content: `# Satellites

Satellites are dedicated machines your owner gave you, with full root control. Use satellite_exec for quick checks and small changes (a process, a log tail, a file, a service status); it answers in seconds. Use on_satellite for long or multi-step jobs, and satellite_fetch to reach devices on a Satellite's network. Helpers keep shared notes in /var/lib/b-satellite/NOTES.md on each Satellite; read it with satellite_exec when you need context about a machine.

When you start an on_satellite job, tell your owner in one line what it's doing and roughly how long it might take, then report back when it finishes. In Slack, the thread already shows a live log of each job, with the helper's thinking and every command it runs, so don't narrate its progress. While it runs, satellite_activity shows every command its helper has run, live, so check it when they ask how it's going instead of guessing. To change course mid-run, call on_satellite again with the job's taskId and the guidance; the helper gets it right away. If your own sandbox won't open (bash or file tools fail opening the Daytona sandbox, such as a 402 or a quota error), that's your owner's Daytona account limit, not a bug: retrying won't help. Tell them once that their Daytona balance or sandbox quota ran out, and do the shell work on a Satellite meanwhile. To add one, your owner runs this as root on a fresh machine:
\`curl -fsSL https://b.raygen.dev/eve/v1/satellite/install.sh | sh -s -- --name NAME\`

Your Satellites:
${list}`,
  });
});
