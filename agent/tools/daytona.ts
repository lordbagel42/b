import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner, ownerApproval } from "../lib/owner.js";

// b's sandboxes run on Daytona (lib/daytona-sandbox.ts), and the owner asks b about them: what's
// running, what it cost, why one is stuck. One tool reaches Daytona's own API with the deployment's
// DAYTONA_API_KEY, so b can answer from the source instead of a dashboard screenshot. Reads run freely;
// anything that changes state (stop, delete, settings) waits for the owner's approval.
const BASES = { core: "https://app.daytona.io/api", analytics: "https://analytics.app.daytona.io" } as const;
const MAX_OUTPUT = 20_000;

let organizationId: Promise<string> | undefined;
// The key belongs to one organization, which every org-scoped path needs; it never changes per deploy.
const org = (key: string) =>
  (organizationId ??= fetch(`${BASES.core}/api-keys/current`, { headers: { authorization: `Bearer ${key}` } })
    .then(async (res) => {
      if (!res.ok) throw new Error(`Daytona answered ${res.status} looking up this key's organization`);
      return ((await res.json()) as { organizationId: string }).organizationId;
    })
    .catch((error) => {
      organizationId = undefined;
      throw error;
    }));

const daytona = defineTool({
  description:
    "Owner only: call Daytona's API, where your own sandboxes run, to answer questions about them: what's running, usage and cost, quotas, snapshots, and who did what. GET runs freely; any other method asks your owner first. " +
    "Write {org} in a path for your organization's ID. Responses over 20k characters are cut, so filter with query params (limit, page, labels). " +
    'api "core" (app.daytona.io/api): GET /sandbox?limit=50 lists sandboxes (state, cpu/memory/disk, labels, snapshot, lastActivityAt); GET /sandbox/{idOrName}; POST /sandbox/{idOrName}/stop; DELETE /sandbox/{idOrName}; ' +
    "GET /snapshots; GET /organizations/{org}/usage (CPU/memory/disk quota against what's in use now, per region); GET /audit/organizations/{org}?limit=50 (create/start/stop/delete history with actor and time). " +
    'api "analytics" (real billed usage, in USD; from and to are required ISO times): GET /organization/{org}/usage/aggregated?from=&to= (totals: sandbox count, CPU/RAM/disk seconds, totalPrice); ' +
    "GET /organization/{org}/usage/sandbox?from=&to= (the same per sandbox id); GET /organization/{org}/usage/chart?from=&to=; GET /organization/{org}/sandbox/{sandboxId}/usage?from=&to=. Usage lands minutes after it happens. " +
    "The wallet balance, invoices, and payment methods need a dashboard login, not this key: send your owner to https://app.daytona.io/dashboard for those. " +
    "Yours are labeled app=b. eve=session sandboxes are conversations, named eve-<hash of the session id>: each stops after going idle (or 60 idle minutes at most), keeps its disk, archives after 7 days stopped, and is deleted when its session ends. " +
    "eve=template ones briefly build eve-tpl-* snapshots during deploys; eve=repair ones are short-lived repair-factory checks. Each session sandbox is 2 vCPU, 4 GiB, 10 GiB. " +
    "Rates: $0.0504 per vCPU-hour and $0.0162 per GiB-hour of memory while started (about $0.166/hour for one of yours), disk $0.000108 per GiB-hour past 5 free GiB even while stopped, archived free. " +
    "Never stop or delete a session sandbox that is in use without your owner asking: it holds that conversation's files.",
  inputSchema: z.object({
    api: z.enum(["core", "analytics"]).default("core"),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    path: z.string().regex(/^\/[^\s?#]*$/, "a path like /sandbox or /organization/{org}/usage/aggregated, without a query string"),
    query: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("Query parameters, such as { limit: 50 }."),
    body: z.unknown().optional().describe("JSON body for POST, PUT, or PATCH."),
  }),
  availableInSubagents: false,
  approval: {
    ...ownerApproval((ctx) => (ctx.toolInput?.method ?? "GET") === "GET"),
    prompt: ({ input }) => `${String(input.method)} Daytona ${String(input.api ?? "core")} ${String(input.path)}?`,
  },
  label: { start: ({ method, path }) => `${method === "GET" ? "Checking" : "Changing"} Daytona: ${path}` },
  async execute({ api, method, path, query, body }, ctx) {
    const key = process.env.DAYTONA_API_KEY;
    if (!key) return { error: "DAYTONA_API_KEY isn't set on this deployment." };
    let url: URL;
    try {
      url = new URL(BASES[api] + (path.includes("{org}") ? path.replaceAll("{org}", await org(key)) : path));
    } catch (error) {
      return { error: (error as Error).message };
    }
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, String(value));
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(30_000)]),
    });
    const text = (await res.text()).replaceAll(key, "[DAYTONA_API_KEY]");
    const cut = text.length > MAX_OUTPUT;
    let data: unknown = cut ? text.slice(0, MAX_OUTPUT) : text;
    if (!cut) {
      try {
        data = JSON.parse(text);
      } catch {}
    }
    return { status: res.status, ...(cut ? { truncated: `${text.length} characters; showing the first ${MAX_OUTPUT}` } : {}), data };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? daytona : null));
