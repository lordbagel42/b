import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const atlas = defineTool({
  description: `Look things up in your atlas: everything you've found that your owner has, refreshed every 30 minutes from Cloudflare (zones, DNS, tunnels, Workers, R2, Pages), GitHub repos, Atom (devices with their firmware and variable names, fleets, dashboards, OTA rollouts), Vercel (projects, domains, storage), your owner's 1000 most recent Amp threads (titles, labels, repos; no message text), and each Satellite's network (LAN hosts and the services they answer on, and the Satellite's own services). Search by text, kind, or source; list recent changes; or refresh now.`,
  inputSchema: z.object({
    search: z.string().optional().describe("Matches names, locators, and data."),
    kind: z
      .string()
      .optional()
      .describe("zone, dns-record, tunnel, worker, r2-bucket, pages-project, repo, atom-device, atom-fleet, atom-dashboard, atom-rollout, vercel-project, vercel-domain, vercel-store, amp-thread, lan-host, or local-service."),
    source: z.string().optional().describe("cloudflare, github, atom, vercel, amp, or satellite:NAME."),
    changes: z.boolean().optional().describe("List what was added, changed, or removed recently instead of searching."),
    hours: z.number().int().positive().max(24 * 30).optional().describe("How far back to list changes. Default 24."),
    includeGone: z.boolean().optional().describe("Include things that have disappeared."),
    refresh: z.boolean().optional().describe("Run every collector now before answering. Takes up to a minute."),
    limit: z.number().int().positive().max(200).optional(),
  }),
  availableInSubagents: false,
  label: { start: ({ refresh, changes }) => (refresh ? "Refreshing my map of your stuff" : changes ? "Checking what changed" : "Looking through my notes") },
  async execute(input) {
    const atlas = await import("../lib/atlas.js");
    const refreshed = input.refresh ? await (await import("../lib/collectors/index.js")).collectAll() : undefined;
    const result = input.changes
      ? { changes: await atlas.changes(input.hours ?? 24, input.limit ?? 50) }
      : { things: await atlas.search({ text: input.search, kind: input.kind, source: input.source, includeGone: input.includeGone, limit: input.limit }) };
    return { ...(refreshed && { refreshed }), ...result };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? atlas : null));
