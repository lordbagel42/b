import type { Found } from "../atlas.js";

const API = "https://api.vercel.com";

async function vercel(path: string): Promise<any> {
  const team = process.env.VERCEL_ATLAS_TEAM_ID;
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API}${path}${team ? `${sep}teamId=${team}` : ""}`, {
    headers: { authorization: `Bearer ${process.env.VERCEL_ATLAS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`Vercel ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Vercel projects, domains, and storage. Production deploy churn is data, not a change worth noticing. */
export async function collect(): Promise<Found[]> {
  const found: Found[] = [];
  for (let until: number | undefined; ; ) {
    const page = await vercel(`/v10/projects?limit=100${until ? `&until=${until}` : ""}`);
    for (const p of page.projects ?? []) {
      const prod = p.targets?.production;
      const stable = {
        framework: p.framework ?? undefined,
        nodeVersion: p.nodeVersion,
        repo: p.link?.repo ? `${p.link.org ?? p.link.owner ?? ""}/${p.link.repo}` : undefined,
        domains: prod?.alias?.filter((a: string) => !a.endsWith(".vercel.app")),
      };
      found.push({
        key: p.id,
        kind: "vercel-project",
        name: p.name,
        locator: prod?.alias?.[0] ? `https://${prod.alias[0]}` : undefined,
        data: { ...stable, productionState: prod?.readyState, productionDeployedAt: prod?.createdAt ? new Date(prod.createdAt).toISOString() : undefined },
        stable,
      });
    }
    until = page.pagination?.next ?? undefined;
    if (!until) break;
  }
  for (const d of (await vercel("/v5/domains?limit=100")).domains ?? []) {
    const stable = { verified: d.verified, serviceType: d.serviceType, registrar: d.registrar ?? undefined };
    found.push({ key: d.id ?? d.name, kind: "vercel-domain", name: d.name, locator: `https://${d.name}`, data: stable });
  }
  for (const s of (await vercel("/v1/storage/stores")).stores ?? []) {
    const stable = { product: s.product?.name ?? s.type, projects: s.projectsMetadata?.map((m: any) => m.name) };
    found.push({ key: s.id, kind: "vercel-store", name: s.name, data: stable });
  }
  return found;
}
