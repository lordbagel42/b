import type { Found } from "../atlas.js";
import type { Satellite } from "../../satellites/satellites.js";

/**
 * A fixed survey of one Satellite's network: its own services, LAN neighbors, and what they answer on.
 * A Satellite told not to scan (one on a VPS it must not sweep) answers `scanning: "disabled"`; it then
 * reports nothing, which makes `record` mark the hosts it found on earlier runs as gone.
 */
export async function collect(sat: Satellite): Promise<Found[]> {
  const { callSatellite } = await import("../../satellites/satellites.js");
  const res = await callSatellite(sat, "/v1/scan", { body: {}, signal: AbortSignal.timeout(120_000) });
  if (res.status === 404) {
    // Daemons installed before LAN scans have no /v1/scan. Rerunning the installer updates in place.
    throw new Error(
      `Satellite ${sat.name}'s daemon is too old to scan. Update it with satellite_exec: ` +
        "systemd-run --unit=b-satellite-update --collect sh -c 'sleep 2; curl -fsSL https://b.raygen.dev/eve/v1/satellite/install.sh | sh' " +
        "(it restarts the Satellite, so it's unreachable for a minute or two).",
    );
  }
  if (!res.ok) throw new Error(`scan failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const scan = (await res.json()) as {
    scanning?: "disabled";
    listening: { address: string; process?: string }[];
    hosts: { ip: string; mac?: string; name?: string; open: number[]; http: Record<string, { status: number; server?: string; title?: string; location?: string }> }[];
  };
  if (scan.scanning === "disabled") return [];
  const found: Found[] = [];
  for (const l of scan.listening) {
    found.push({ key: l.address, kind: "local-service", name: `${l.process ?? "?"} on ${l.address}`, data: l });
  }
  for (const h of scan.hosts) {
    const titles = Object.entries(h.http)
      .map(([port, b]) => `${port}: ${b.title ?? b.server ?? b.status}`)
      .join(", ");
    found.push({
      key: h.mac ?? h.ip,
      kind: "lan-host",
      name: h.name ?? h.ip,
      locator: h.ip,
      data: { ...h, via: sat.name },
      stable: { ip: h.ip, name: h.name, open: h.open, titles },
    });
  }
  return found;
}
