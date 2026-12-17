import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const atlas = defineTool({
  description: [
    "Look things up in your atlas: everything your owner has and everything you can touch, refreshed every 30 minutes.",
    "It covers Cloudflare (zones, DNS, tunnels, Workers, R2, Pages), GitHub repos, Atom (devices with firmware and variable names, fleets, dashboards, OTA rollouts), Vercel (projects, domains, storage),",
    "Home Assistant (integrations, areas, devices, entities, automations, scripts, scenes), the apps in your owner's Executor, every tool on your MCP connections, the credentials you hold (names and hosts, never values),",
    "your owner's 1000 most recent Amp threads (titles, labels, repos; no message text), and each Satellite's network (LAN hosts and the services they answer on, and its own services).",
    "Search by text, kind, or source; list recent changes; list what you haven't explored yet; or refresh now.",
    "Each result has an id and your notes on it. After you've figured out how to use something, record it with learned, so you and your future self know.",
  ].join(" "),
  inputSchema: z.object({
    search: z.string().optional().describe("Matches names, locators, data, and your notes."),
    kind: z
      .string()
      .optional()
      .describe(
        "zone, dns-record, tunnel, worker, r2-bucket, pages-project, repo, atom-device, atom-fleet, atom-dashboard, atom-rollout, vercel-project, vercel-domain, vercel-store, " +
          "ha-integration, ha-area, ha-device, ha-entity, ha-automation, ha-script, ha-scene, executor-app, mcp-tool, credential, amp-thread, lan-host, or local-service.",
      ),
    source: z
      .string()
      .optional()
      .describe("cloudflare, github, atom, vercel, home-assistant, executor, mcp (or mcp:SERVER), credentials, amp, or satellite:NAME."),
    changes: z.boolean().optional().describe("List what was added, changed, or removed recently instead of searching."),
    hours: z
      .number()
      .int()
      .positive()
      .max(24 * 30)
      .optional()
      .describe("How far back to list changes. Default 24."),
    unexplored: z.boolean().optional().describe("Only things you haven't recorded notes on yet, newest first."),
    includeGone: z.boolean().optional().describe("Include things that have disappeared."),
    learned: z
      .object({ id: z.string(), notes: z.string().min(1) })
      .optional()
      .describe(
        "Record what you learned about the thing with this id: what it is, how to use it, and the skill or app you made for it. Replaces earlier notes.",
      ),
    refresh: z.boolean().optional().describe("Run every collector now before answering. Takes up to a minute."),
    limit: z.number().int().positive().max(200).optional(),
  }),
  availableInSubagents: false,
  label: {
    start: ({ refresh, changes, learned }) =>
      learned
        ? "Noting what I learned"
        : refresh
          ? "Refreshing my map of your stuff"
          : changes
            ? "Checking what changed"
            : "Looking through my notes",
  },
  async execute(input) {
    const atlas = await import("../lib/atlas/atlas.js");
    if (input.learned) {
      const thing = await atlas.learn(input.learned.id, input.learned.notes);
      return thing ? { noted: thing } : { error: `Nothing in the atlas has id ${input.learned.id}. Search first and use its id.` };
    }
    const refreshed = input.refresh ? await (await import("../lib/atlas/collectors/index.js")).collectAll() : undefined;
    const result = input.changes
      ? { changes: await atlas.changes(input.hours ?? 24, input.limit ?? 50) }
      : {
          things: await atlas.search({
            text: input.search,
            kind: input.kind,
            source: input.source,
            includeGone: input.includeGone,
            unexplored: input.unexplored,
            limit: input.limit,
          }),
        };
    return { ...(refreshed && { refreshed }), ...result };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? atlas : null));
