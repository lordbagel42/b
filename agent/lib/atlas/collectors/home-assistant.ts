import type { Found } from "../atlas.js";

type Area = { area_id: string; name: string; floor_id?: string | null; aliases?: string[] };
type Floor = { floor_id: string; name: string };
type Device = {
  id: string;
  name: string | null;
  name_by_user: string | null;
  manufacturer: string | null;
  model: string | null;
  sw_version: string | null;
  area_id: string | null;
  config_entries: string[];
  disabled_by: string | null;
  entry_type: string | null;
};
type Entity = {
  entity_id: string;
  name: string | null;
  original_name: string | null;
  platform: string;
  device_id: string | null;
  area_id: string | null;
  disabled_by: string | null;
  hidden_by: string | null;
  entity_category: string | null;
  unique_id: string;
  labels?: string[];
};
type Entry = { entry_id: string; domain: string; title: string; state: string; source: string; disabled_by: string | null };

// Automations, scripts and scenes are things b can learn and improve; everything else is an entity.
const KIND: Record<string, string> = { automation: "ha-automation", script: "ha-script", scene: "ha-scene" };

/**
 * The owner's Home Assistant: integrations, areas, devices, and entities with where they live. States
 * aren't recorded (they churn); the logbook index in lib/atlas/home-events.ts keeps those.
 */
export async function collect(): Promise<Found[]> {
  const { HOME_ASSISTANT_URL, withWs } = await import("../home-assistant.js");
  const [areas, floors, devices, entities, entries] = (await withWs((call) =>
    Promise.all([
      call({ type: "config/area_registry/list" }),
      call({ type: "config/floor_registry/list" }),
      call({ type: "config/device_registry/list" }),
      call({ type: "config/entity_registry/list" }),
      call({ type: "config_entries/get" }),
    ]),
  )) as [Area[], Floor[], Device[], Entity[], Entry[]];
  const areaName = (id: string | null | undefined) => areas.find((a) => a.area_id === id)?.name;
  const integrationOf = (ids: string[]) => ids.map((id) => entries.find((e) => e.entry_id === id)?.domain).filter(Boolean);
  const found: Found[] = [];

  for (const e of entries) {
    const stable = { domain: e.domain, state: e.state, disabled: e.disabled_by ?? undefined };
    found.push({
      key: e.entry_id,
      kind: "ha-integration",
      name: e.title || e.domain,
      locator: `${HOME_ASSISTANT_URL}/config/integrations/integration/${e.domain}`,
      data: { ...stable, source: e.source },
      stable,
    });
  }
  for (const a of areas) {
    const data = { floor: floors.find((f) => f.floor_id === a.floor_id)?.name, aliases: a.aliases?.length ? a.aliases : undefined };
    found.push({ key: a.area_id, kind: "ha-area", name: a.name, locator: `${HOME_ASSISTANT_URL}/config/areas/area/${a.area_id}`, data });
  }
  for (const d of devices) {
    if (d.disabled_by) continue;
    const data = {
      manufacturer: d.manufacturer ?? undefined,
      model: d.model ?? undefined,
      firmware: d.sw_version ?? undefined,
      area: areaName(d.area_id),
      integrations: integrationOf(d.config_entries),
      service: d.entry_type === "service" || undefined,
      entities: entities.filter((e) => e.device_id === d.id && !e.disabled_by).map((e) => e.entity_id),
    };
    found.push({
      key: d.id,
      kind: "ha-device",
      name: d.name_by_user ?? d.name ?? d.id,
      locator: `${HOME_ASSISTANT_URL}/config/devices/device/${d.id}`,
      data,
    });
  }
  for (const e of entities) {
    if (e.disabled_by) continue;
    const domain = e.entity_id.split(".")[0]!;
    const device = devices.find((d) => d.id === e.device_id);
    const data = {
      domain,
      integration: e.platform,
      area: areaName(e.area_id ?? device?.area_id),
      device: device ? (device.name_by_user ?? device.name ?? undefined) : undefined,
      hidden: e.hidden_by ? true : undefined,
      category: e.entity_category ?? undefined,
      labels: e.labels?.length ? e.labels : undefined,
      configId: KIND[domain] ? e.unique_id : undefined,
    };
    found.push({
      key: e.entity_id,
      kind: KIND[domain] ?? "ha-entity",
      name: e.name ?? e.original_name ?? e.entity_id,
      locator: e.entity_id,
      data,
    });
  }
  return found;
}
