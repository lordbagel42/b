import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { HOME_ASSISTANT_MCP } from "../lib/mcp-servers";

// Home Assistant's MCP server can switch things but not say which room they're in or move them, and
// its REST API can't either: the area registries are only on its WebSocket API. Same host and token
// as the home-assistant connection, so no Satellite and no approvals (owner rule: their own devices).

type Ws = { send(data: string): void; close(): void };

async function withHomeAssistant<T>(use: (call: (msg: Record<string, unknown>) => Promise<unknown>) => Promise<T>, signal?: AbortSignal) {
  const { connectionToken } = await import("../lib/credentials.js");
  const { token } = await connectionToken("HOME_ASSISTANT_TOKEN", HOME_ASSISTANT_MCP);
  const url = new URL("/api/websocket", HOME_ASSISTANT_MCP);
  url.protocol = "wss:";
  const ws = new WebSocket(url) as unknown as Ws & EventTarget;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  let nextId = 1;
  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("error", () => reject(new Error("Couldn't reach Home Assistant's WebSocket API.")));
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String((event as MessageEvent).data)) as { type: string; id?: number; success?: boolean; result?: unknown; error?: { message?: string } };
      if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: token }));
      else if (msg.type === "auth_ok") resolve();
      else if (msg.type === "auth_invalid") reject(new Error("Home Assistant rejected HOME_ASSISTANT_TOKEN."));
      else if (msg.type === "result" && msg.id !== undefined) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.success) p?.resolve(msg.result);
        else p?.reject(new Error(msg.error?.message ?? "Home Assistant refused the request."));
      }
    });
  });
  const timeout = setTimeout(() => ws.close(), 20_000);
  signal?.addEventListener("abort", () => ws.close());
  try {
    await ready;
    const call = (msg: Record<string, unknown>) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ ...msg, id }));
      });
    return await use(call);
  } finally {
    clearTimeout(timeout);
    ws.close();
  }
}

type Area = { area_id: string; name: string };
type Device = { id: string; name: string | null; name_by_user: string | null; area_id: string | null };
type Entity = { entity_id: string; name: string | null; original_name: string | null; device_id: string | null; area_id: string | null };

const home_assistant_areas = defineTool({
  description:
    "Rooms (areas) in your owner's Home Assistant. list: areas, and entities matching query with their room, where the room comes from " +
    "(the entity or its device), and device. Anything with no room isn't covered by an area command like HassTurnOff with area. " +
    "set_area: move an entity, or a device by id, into a room by area id or name; for an entity that belongs to a device, the whole device " +
    'moves and the entity follows it. area "" clears the room. Runs freely: it is their own house.',
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["list", "set_area"]),
    query: z.string().describe('list: part of an entity id or name to match, like "light." or "glow". "" for all. Unused for set_area.'),
    target: z.string().describe('set_area: an entity id like light.desk, or a device id. "" for list.'),
    area: z.string().describe('set_area: an area id or name like "Raygen\'s Room", or "" to clear. "" for list.'),
  }),
  availableInSubagents: false,
  label: { start: ({ action, target }) => (action === "list" ? "Reading Home Assistant rooms" : `Moving ${target}`) },
  async execute({ action, query, target, area }, ctx) {
    return withHomeAssistant(async (call) => {
      const [areas, devices, entities] = (await Promise.all([
        call({ type: "config/area_registry/list" }),
        call({ type: "config/device_registry/list" }),
        call({ type: "config/entity_registry/list" }),
      ])) as [Area[], Device[], Entity[]];
      const areaName = (id: string | null) => areas.find((a) => a.area_id === id)?.name ?? null;
      const deviceOf = (id: string | null) => devices.find((d) => d.id === id);
      const describe = (e: Entity) => {
        const device = deviceOf(e.device_id);
        const roomId = e.area_id ?? device?.area_id ?? null;
        return {
          entity_id: e.entity_id,
          name: e.name ?? e.original_name,
          room: areaName(roomId),
          roomFrom: e.area_id ? "entity" : device?.area_id ? "device" : "none",
          device: device ? { id: device.id, name: device.name_by_user ?? device.name, room: areaName(device.area_id) } : null,
        };
      };

      if (action === "list") {
        const q = query.trim().toLowerCase();
        const matched = entities.filter((e) => !q || e.entity_id.includes(q) || (e.name ?? e.original_name ?? "").toLowerCase().includes(q));
        return { areas: areas.map((a) => ({ id: a.area_id, name: a.name })), entities: matched.slice(0, 200).map(describe), more: Math.max(0, matched.length - 200) };
      }

      const wanted = area.trim();
      const found = wanted ? areas.find((a) => a.area_id === wanted || a.name.toLowerCase() === wanted.toLowerCase()) : null;
      if (wanted && !found) return { error: `No area "${wanted}". Areas: ${areas.map((a) => `${a.name} (${a.area_id})`).join(", ")}` };
      const areaId = found?.area_id ?? null;
      const id = target.trim();
      const entity = entities.find((e) => e.entity_id === id);
      const deviceId = entity ? entity.device_id : devices.some((d) => d.id === id) ? id : null;
      if (!entity && !deviceId) return { error: `${id} isn't an entity id or a device id. List to find it.` };
      if (deviceId) {
        await call({ type: "config/device_registry/update", device_id: deviceId, area_id: areaId });
        // The entity's own room would override its device's; clear it so it follows the device.
        if (entity?.area_id) await call({ type: "config/entity_registry/update", entity_id: entity.entity_id, area_id: null });
      } else {
        await call({ type: "config/entity_registry/update", entity_id: entity!.entity_id, area_id: areaId });
      }
      const after = (await call({ type: "config/entity_registry/list" })) as Entity[];
      const devicesAfter = (await call({ type: "config/device_registry/list" })) as Device[];
      devices.splice(0, devices.length, ...devicesAfter);
      const moved = entity ? describe(after.find((e) => e.entity_id === entity.entity_id)!) : { device: deviceId, room: areaName(areaId) };
      return { moved, ...(deviceId && entity && { note: "Moved the whole device; the entity follows it." }) };
    }, ctx.abortSignal);
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? home_assistant_areas : null));
