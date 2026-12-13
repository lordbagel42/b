import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/turn-clock.js";

// Tells b which Satellites it has, in the owner's sessions only.
export default defineDynamic(async (ctx) => {
  if (ctx.session.auth.current?.attributes.role !== "owner") return null;
  const { listSatellites } = await import("../lib/satellites.js");
  const sats = await listSatellites();
  // One DB read on every owner turn; the pre_model line's marks show what it cost.
  mark(ctx.session.id, ctx.turn?.id, "satellites");
  const list = sats.length
    ? sats
        .map((s) => `- ${s.name}: ${s.info.hostname}, ${s.info.arch}, networks ${s.info.subnets.join(", ") || "none"}${s.info.docker ? ", docker" : ""}${s.info.labels.length ? `, labels ${s.info.labels.join(", ")}` : ""}`)
        .join("\n")
    : "None yet.";
  return defineInstructions({
    content: `# Satellites

Satellites are dedicated machines your owner gave you, with full root control. Use satellite_exec for quick checks and small changes (a process, a log tail, a file, a service status); it answers in seconds. Use on_satellite for long or multi-step jobs, and satellite_fetch to reach devices on a Satellite's network. Helpers keep shared notes in /var/lib/b-satellite/NOTES.md on each Satellite; read it with satellite_exec when you need context about a machine.

When you start an on_satellite job, tell your owner in one line what it's doing and roughly how long it might take, then report back when it finishes. In Slack, the thread already shows a live log of each job, with the helper's thinking and every command it runs, so don't narrate its progress. While it runs, satellite_activity shows every command its helper has run, live, so check it when they ask how it's going instead of guessing. To change course mid-run, call on_satellite again with the job's taskId and the guidance; the helper gets it right away. If your own sandbox won't open (bash or file tools fail with "Failed to open Vercel sandbox session", such as a 402 for Snapshots Storage), that's your owner's Vercel plan limit, not a bug: retrying won't help. Tell them once that their plan's sandbox snapshot storage is full (they pay the invoice or delete old snapshots), and do the shell work on a Satellite meanwhile. To add one, your owner runs this as root on a fresh machine:
\`curl -fsSL https://b.raygen.dev/eve/v1/satellite/install.sh | sh -s -- --name NAME\`

Your Satellites:
${list}`,
  });
});
