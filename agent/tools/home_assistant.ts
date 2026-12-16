import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

// Everything in the owner's Home Assistant that its MCP server (Assist intents on exposed entities)
// can't reach: the event log, history, any service on any entity, templates, automation configs and
// their traces, and the error log. REST and WebSocket with the same token, so no Satellite and no
// approvals (owner rule: it's their own house).

const parse = (data: string) => {
  if (!data.trim()) return {};
  try {
    return JSON.parse(data) as Record<string, unknown>;
  } catch {
    throw new Error("data must be JSON.");
  }
};

const WRITES = new Set(["service", "save_automation", "ws"]);
const FORGEABLE = new Set(["events", "sms"]);

const since = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

const home_assistant = defineTool({
  description: [
    "Your owner's Home Assistant beyond what the home-assistant connection's intent tools (switching, dimming, media, timers on exposed entities) cover.",
    "events: search your index of its logbook (90 days, refreshed before each search): who or what changed what, which automation fired. query filters by words, hours sets how far back.",
    "history: state history of target (entity ids, comma-separated) over hours.",
    "states: current state and attributes of target, or every entity whose id or name contains query.",
    "template: render data as a Jinja template, the fastest way to ask anything about the house (counts, areas, attributes).",
    'service: call any action, target "domain.service" like media_player.play_media, data its JSON fields including entity_id. Returns any response data.',
    'config: read the YAML-equivalent config of target, an automation.* or script.* entity id. save_automation: create or replace an automation; target is its config id ("" for a new one), data its full JSON config (alias, triggers, conditions, actions, mode). Home Assistant reloads it at once.',
    "traces: recent runs of automation target, and with query set to a run_id, that run's full trace: why it fired, which branch it took, where it failed.",
    "problems: the error log, open repairs, and entities that are unavailable.",
    'ws: send data as one raw WebSocket command, like {"type":"config/label_registry/list"}, for anything else.',
    "Load the home-assistant skill before writing automations or debugging.",
  ].join(" "),
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["events", "history", "states", "template", "service", "config", "save_automation", "traces", "problems", "ws"]),
    target: z.string().describe('Entity ids, "domain.service", or an automation config id, per action. "" when unused.'),
    query: z.string().describe('Words to filter by, or a trace run_id. "" when unused.'),
    data: z.string().describe('JSON for service, save_automation and ws; the template text for template. "" when unused.'),
    hours: z
      .number()
      .positive()
      .max(24 * 90)
      .describe("How far back for events and history. 24 when unused."),
  }),
  availableInSubagents: false,
  label: {
    start: ({ action, target }) =>
      ({
        events: "Reading the house's event log",
        history: `Reading ${target || "history"}`,
        states: "Checking the house",
        template: "Asking Home Assistant",
        service: `Running ${target}`,
        config: `Reading ${target}`,
        save_automation: "Saving an automation",
        traces: `Tracing ${target}`,
        problems: "Checking Home Assistant for problems",
        ws: "Asking Home Assistant",
      })[action],
  },
  async execute({ action, target, query, data, hours }, ctx) {
    // Webhook events and texts can be forged, so they can read the house but not change it.
    const via = String(ctx.session.auth.current?.attributes.via ?? "");
    if (WRITES.has(action) && FORGEABLE.has(via)) {
      return { error: `A ${via === "sms" ? "text" : "webhook event"} can't change the house. Ask your owner on Slack.` };
    }
    const signal = ctx.abortSignal;
    const { rest, withWs } = await import("../lib/atlas/home-assistant.js");
    const ids = target.split(/[\s,]+/).filter(Boolean);

    switch (action) {
      case "events": {
        const { indexEvents, searchEvents } = await import("../lib/atlas/home-events.js");
        const indexed = await indexEvents(signal).catch((error: Error) => ({ error: `Couldn't refresh the index: ${error.message}` }));
        return { ...(await searchEvents({ text: query, hours })), ...("error" in indexed && indexed) };
      }
      case "history": {
        if (!ids.length) return { error: "Give target: one or more entity ids." };
        const filter = encodeURIComponent(ids.join(","));
        const rows = await rest<{ state: string; last_changed: string; entity_id?: string }[][]>(
          `/api/history/period/${since(hours)}?filter_entity_id=${filter}&minimal_response&no_attributes`,
          { signal },
        );
        return {
          history: rows.map((series) => ({
            entity_id: series[0]?.entity_id,
            changes: series.length,
            // The newest 200 changes per entity; enough to see a pattern without flooding the turn.
            states: series.slice(-200).map((s) => [s.last_changed, s.state]),
          })),
        };
      }
      case "states": {
        if (ids.length === 1) return rest(`/api/states/${ids[0]}`, { signal });
        const all = await rest<{ entity_id: string; state: string; attributes: Record<string, unknown> }[]>("/api/states", { signal });
        const q = query.toLowerCase();
        const matched = all.filter(
          (s) =>
            (ids.length ? ids.includes(s.entity_id) : true) &&
            (!q || `${s.entity_id} ${s.attributes.friendly_name ?? ""}`.toLowerCase().includes(q)),
        );
        return { states: matched.slice(0, 150), more: Math.max(0, matched.length - 150) };
      }
      case "template":
        return { result: await rest<string>("/api/template", { body: { template: data }, signal }) };
      case "service": {
        const [domain, service] = target.split(".");
        if (!domain || !service) return { error: 'target must be "domain.service", like light.turn_on.' };
        const body = parse(data);
        // Actions that return data (weather forecasts, calendar events, Music Assistant searches) need
        // ?return_response, and actions that don't refuse it, so try with it first.
        try {
          return await rest(`/api/services/${domain}/${service}?return_response`, { body, signal });
        } catch (error) {
          if (!/\b400\b/.test(String(error))) throw error;
          const changed = await rest<{ entity_id: string; state: string }[]>(`/api/services/${domain}/${service}`, { body, signal });
          return { changed: changed.map((s) => ({ entity_id: s.entity_id, state: s.state })) };
        }
      }
      case "config": {
        const domain = target.split(".")[0];
        if (domain !== "automation" && domain !== "script") return { error: "target must be an automation.* or script.* entity id." };
        return withWs((call) => call({ type: `${domain}/config`, entity_id: target }), signal);
      }
      case "save_automation": {
        const config = parse(data);
        if (!config.alias) return { error: "data needs at least alias, triggers and actions." };
        const id = target.trim() || String(Date.now());
        await rest(`/api/config/automation/config/${encodeURIComponent(id)}`, { body: config, signal });
        return { saved: id, note: "Home Assistant reloaded it. Its entity id comes from the alias; check with states." };
      }
      case "traces":
        return withWs(async (call) => {
          // Traces are keyed by the automation's config id, not its entity id.
          const entity = (await call({ type: "config/entity_registry/get", entity_id: target })) as { unique_id: string };
          const item = { domain: "automation", item_id: entity.unique_id };
          if (query) return call({ type: "trace/get", ...item, run_id: query });
          return { runs: await call({ type: "trace/list", ...item }) };
        }, signal);
      case "problems":
        return withWs(async (call) => {
          const [log, repairs, states] = await Promise.all([
            call({ type: "system_log/list" }) as Promise<
              { name: string; message: string[]; level: string; count: number; timestamp: number }[]
            >,
            call({ type: "repairs/list_issues" }) as Promise<{
              issues: { domain: string; issue_id: string; severity: string; ignored: boolean; translation_key?: string }[];
            }>,
            call({ type: "get_states" }) as Promise<{ entity_id: string; state: string }[]>,
          ]);
          return {
            log: log.slice(0, 40).map((l) => ({
              level: l.level,
              source: l.name,
              count: l.count,
              at: new Date(l.timestamp * 1000).toISOString(),
              message: l.message.join(" ").slice(0, 400),
            })),
            repairs: repairs.issues.filter((i) => !i.ignored),
            unavailable: states.filter((s) => s.state === "unavailable").map((s) => s.entity_id),
          };
        }, signal);
      case "ws":
        return withWs((call) => call(parse(data)), signal);
    }
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? home_assistant : null));
