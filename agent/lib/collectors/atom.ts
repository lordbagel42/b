import type { Found } from "../atlas.js";

const API = "https://atom.raygen.dev/api/v1";

async function atom(path: string): Promise<any> {
  const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${process.env.ATOM_API_TOKEN}` } });
  if (!res.ok) throw new Error(`Atom ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/**
 * Atom devices, fleets, dashboards, and OTA rollouts. Records variable names, never their values.
 * Only firmware, fleet, and approval count as changes, so online flapping and last-seen churn stay quiet.
 */
export async function collect(): Promise<Found[]> {
  const [{ devices }, { fleets }, { dashboards }, { rollouts }] = await Promise.all([
    atom("/devices"),
    atom("/fleets"),
    atom("/dashboards"),
    atom("/rollouts"),
  ]);
  const found: Found[] = [];
  for (const d of devices ?? []) {
    const stable = { fleet: d.fleet, platform: d.platform, firmwareVersion: d.firmware_version, approval: d.approval, development: d.development };
    found.push({
      key: String(d.id),
      kind: "atom-device",
      name: d.name,
      locator: d.uid,
      data: {
        ...stable,
        uid: d.uid,
        online: d.online,
        lastSeen: d.last_seen_at,
        chip: d.info?.chip,
        functions: d.functions,
        variables: [...new Set([...Object.keys(d.variable_types ?? {}), ...Object.keys(d.variables ?? {})])],
        components: (d.components ?? []).map((c: any) => `${c.name} (${c.type})`),
      },
      stable,
    });
  }
  for (const f of fleets ?? []) {
    const stable = { description: f.description || undefined, platform: f.platform || undefined, autoApprove: f.auto_approve, firmwareReleaseId: f.firmware_release_id };
    found.push({
      key: String(f.id),
      kind: "atom-fleet",
      name: f.name,
      data: { ...stable, devices: f.device_count, online: f.online_count },
      stable,
    });
  }
  for (const b of dashboards ?? []) {
    const stable = { slug: b.slug, public: b.public, version: b.version };
    found.push({ key: String(b.id), kind: "atom-dashboard", name: b.name, data: stable });
  }
  for (const r of rollouts ?? []) {
    const stable = { status: r.status, fleet: r.fleet ?? r.fleet_id, releaseId: r.release_id ?? r.firmware_release_id };
    found.push({ key: String(r.id), kind: "atom-rollout", name: r.name ?? `rollout ${r.id}`, data: { ...stable, createdAt: r.created_at }, stable });
  }
  return found;
}
