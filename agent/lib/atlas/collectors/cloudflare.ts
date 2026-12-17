import type { Found } from "../atlas.js";

const API = "https://api.cloudflare.com/client/v4";

async function cf<T = any>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${API}${path}${sep}page=${page}&per_page=${path.includes("/dns_records") ? 1000 : path.includes("/pages/") ? 10 : 50}`, {
      headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
    });
    const json = (await res.json()) as { success: boolean; result: any; result_info?: { total_pages?: number }; errors: unknown };
    if (!json.success) throw new Error(`Cloudflare ${path}: ${JSON.stringify(json.errors)}`);
    const items = Array.isArray(json.result) ? json.result : (json.result?.buckets ?? []);
    out.push(...items);
    if (!json.result_info?.total_pages || page >= json.result_info.total_pages || items.length === 0) return out;
  }
}

/** Zones, DNS records, tunnels, Workers, R2 buckets, and Pages projects. */
export async function collect(): Promise<Found[]> {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID!;
  const found: Found[] = [];
  const zones = await cf(`/zones`);
  for (const z of zones) {
    found.push({ key: z.id, kind: "zone", name: z.name, locator: `https://${z.name}`, data: { status: z.status, plan: z.plan?.name } });
    for (const r of await cf(`/zones/${z.id}/dns_records`)) {
      found.push({
        key: r.id,
        kind: "dns-record",
        name: `${r.type} ${r.name}`,
        locator: r.name,
        data: { zone: z.name, type: r.type, name: r.name, content: r.content, proxied: r.proxied, comment: r.comment ?? undefined },
      });
    }
  }
  for (const t of await cf(`/accounts/${account}/cfd_tunnel?is_deleted=false`)) {
    found.push({ key: t.id, kind: "tunnel", name: t.name, data: { status: t.status, connections: t.connections?.length ?? 0 }, stable: { status: t.status } });
  }
  for (const w of await cf(`/accounts/${account}/workers/scripts`)) {
    found.push({ key: w.id, kind: "worker", name: w.id, data: { modified: w.modified_on, created: w.created_on, handlers: w.handlers }, stable: { handlers: w.handlers } });
  }
  for (const b of await cf(`/accounts/${account}/r2/buckets`)) {
    found.push({ key: b.name, kind: "r2-bucket", name: b.name, data: { created: b.creation_date, location: b.location } });
  }
  for (const p of await cf(`/accounts/${account}/pages/projects`)) {
    found.push({
      key: p.name,
      kind: "pages-project",
      name: p.name,
      locator: p.subdomain ? `https://${p.subdomain}` : undefined,
      data: { domains: p.domains, repo: p.source?.config ? `${p.source.config.owner}/${p.source.config.repo_name}` : undefined, latest: p.latest_deployment?.created_on },
      stable: { domains: p.domains, repo: p.source?.config?.repo_name },
    });
  }
  return found;
}
