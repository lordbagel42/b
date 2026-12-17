import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";

// Every argument is required: DeepSeek leaves optional fields out.
const event_sources = defineTool({
  description:
    "Connect yourself to a new event source with no code change: a service's webhook, event stream, websocket, or anything you can poll. " +
    "Load the event-sources skill before creating one. " +
    "create kind webhook gives you an ingest URL (with its token) to register with the service. " +
    "create kind listener runs code you wrote on a Satellite and keeps it running: it prints one JSON object per event on stdout. " +
    'Conversations then watch a source with eve__subscribe({ source: "sources", event: "<name>", input: <filter> }). ' +
    "list shows every source and its health; peek shows a source's latest events and, for a listener, its log; " +
    "update replaces the description, fields, code, language, satellite, or credentials you pass and restarts a listener; " +
    "restart restarts a listener; rotate issues a new token (restarting a listener; re-register a webhook URL); remove deletes a source and its events.",
  inputSchema: z.object({
    action: z.enum(["list", "create", "update", "remove", "peek", "restart", "rotate"]),
    name: z.string().describe('Lower-case source name, such as "particle" or "home-assistant". Pass "" when listing.'),
    description: z
      .string()
      .max(500)
      .describe(
        'What the source sends and what its events look like, shown when searching for events to subscribe to. Pass "" to leave unchanged.',
      ),
    kind: z.enum(["webhook", "listener", ""]).describe('create only. Pass "" otherwise.'),
    fields: z
      .object({ id: z.string(), name: z.string(), subject: z.string(), at: z.string() })
      .describe(
        'Dotted paths in each event to its unique ID, name, subject, and time, such as Particle\'s {"id":"","name":"event","subject":"coreid","at":"published_at"}. ' +
          'Pass "" for any path to use the common spellings (id, name/event/event_type/type, subject/entity_id/coreid/device_id, at/published_at/time_fired/timestamp).',
      ),
    satellite: z.string().describe('listener only: the Satellite to run on. Pass "" otherwise or to leave unchanged.'),
    language: z
      .enum(["typescript", "python", "bash", ""])
      .describe('listener only: typescript runs under bun. Pass "" otherwise or to leave unchanged.'),
    code: z.string().max(100_000).describe('listener only: the whole listener program. Pass "" otherwise or to leave unchanged.'),
    credentials: z
      .array(z.string())
      .max(10)
      .describe("listener only: saved credential names the listener gets as environment variables. On update, [] leaves them unchanged."),
  }),
  availableInSubagents: false,
  approval: ownerApproval((ctx) => ["list", "peek"].includes(String(ctx.toolInput?.action))),
  label: {
    start: ({ action, name }) =>
      action === "list"
        ? "Checking event sources"
        : `${{ create: "Connecting", update: "Updating", remove: "Removing", peek: "Peeking at", restart: "Restarting", rotate: "Rotating the token for" }[action]} ${name}`,
  },
  async execute(input) {
    const store = await import("../lib/satellites/sources.js");
    const listener = await import("../lib/satellites/source-listener.js");
    const { action } = input;
    if (action === "list") return { sources: await store.listSources() };

    const name = input.name.trim().toLowerCase();
    if (!store.SOURCE_NAME.test(name))
      return { error: "Name it with a lower-case letter, then up to 39 lower-case letters, digits, or hyphens." };
    const fields = Object.fromEntries(
      Object.entries(input.fields)
        .filter(([, v]) => v.trim())
        .map(([k, v]) => [k, v.trim()]),
    );
    const urlFor = (nonce: string) => `${store.ingestUrl(name)}?token=${store.sourceToken(name, nonce)}`;

    if (action === "create") {
      if (await store.getSource(name)) return { error: `${name} already exists. Use update, or remove it first.` };
      if (!input.description.trim()) return { error: "Describe what the source sends; it's how you'll find it to subscribe." };
      if (input.kind === "") return { error: "Pick kind webhook or listener." };
      const isListener = input.kind === "listener";
      if (isListener && (!input.satellite || !input.language || !input.code.trim()))
        return { error: "A listener needs a satellite, a language, and its code. Test the code with satellite_exec first." };
      if (isListener) {
        const { loadCredentials } = await import("../lib/atlas/credentials.js");
        try {
          await loadCredentials(input.credentials);
        } catch (error) {
          return { error: (error as Error).message };
        }
      }
      const nonce = await store.createSource({
        name,
        description: input.description.trim(),
        kind: input.kind,
        fields,
        satellite: isListener ? input.satellite : null,
        language: isListener ? (input.language as "typescript") : null,
        code: isListener ? input.code : null,
        credentials: isListener ? input.credentials : [],
      });
      if (!isListener)
        return {
          created: name,
          kind: "webhook",
          url: urlFor(nonce),
          note: "POST JSON, a JSON array, or NDJSON. The token may go in the URL or as a Bearer header.",
        };
      return restart(name, "created");
    }

    const source = await store.getSource(name);
    if (!source) return { error: `No source named ${name}. list shows them.` };

    if (action === "remove") {
      if (source.kind === "listener") await listener.stopListener(source).catch(() => undefined);
      await store.removeSource(name);
      return { removed: name, note: "Unsubscribe any conversation still watching it with eve__subscription_stop." };
    }
    if (action === "peek") {
      const events = await store.recentEvents(name, 15);
      const status =
        source.kind === "listener" ? await listener.listenerStatus(source).catch((e) => ({ error: String(e.message ?? e) })) : null;
      return { source, events, listener: status };
    }
    if (action === "rotate") {
      const nonce = await store.rotateToken(name);
      if (source.kind === "listener") return restart(name, "rotated");
      return { rotated: name, url: urlFor(nonce), note: "The old URL stops working now; register this one with the service." };
    }
    if (action === "update") {
      await store.updateSource(name, {
        description: input.description.trim() || undefined,
        fields: Object.keys(fields).length ? fields : undefined,
        satellite: input.satellite || undefined,
        language: (input.language || undefined) as "typescript" | undefined,
        code: input.code.trim() ? input.code : undefined,
        credentials: input.credentials.length ? input.credentials : undefined,
      });
      if (source.kind !== "listener") return { updated: name };
    }
    if (source.kind !== "listener") return { error: `${name} is a webhook; there's nothing to restart.` };
    return restart(name, action === "update" ? "updated" : "restarted");

    async function restart(name: string, done: string) {
      const fresh = (await store.getSource(name))!;
      try {
        const jobId = await listener.startListener(fresh);
        await store.updateSource(name, { jobId, lastError: null });
        return {
          [done]: name,
          kind: "listener",
          satellite: fresh.satellite,
          note: "Running. Peek in a minute to see its events and log; it's restarted automatically if it goes quiet for 10 minutes.",
        };
      } catch (error) {
        await store.setHealth(name, (error as Error).message.slice(0, 500));
        return { error: `${name} is saved but didn't start: ${(error as Error).message}` };
      }
    }
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? event_sources : null));
