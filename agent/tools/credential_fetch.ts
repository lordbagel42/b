import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";
import { hostOf, machineName } from "../lib/satellite-name.js";

const MAX_BODY = 1_000_000;

// Every argument is required: DeepSeek leaves optional object and string fields out.
const credential_fetch = defineTool({
  description:
    "Send an HTTP request that uses saved credentials, without ever seeing them. Write {{credential:NAME}} where the value goes, usually a header " +
    'such as {"authorization": "Bearer {{credential:GITHUB_TOKEN}}"}; {{credential:NAME:base64}} inserts it base64-encoded, for Basic auth with a ' +
    "saved user:password. It goes only to the hosts your owner approved for that credential, and any copy of it in the response is blanked out. " +
    "Send it from b over HTTPS, or from one of your Satellites to reach its local network. Reads run freely; other methods ask your owner first.",
  inputSchema: z.object({
    satellite: z.string().describe('A Satellite to send it from, or "" to send it from b itself.'),
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).describe("Pass {} for none."),
    body: z.string().describe('Pass "" for none.'),
  }),
  availableInSubagents: false,
  approval: {
    // Reads, and credentials the owner marked approval-free (their own Home Assistant), run freely.
    ...ownerApproval(async (ctx) => {
      if (["GET", "HEAD"].includes(String(ctx.toolInput?.method))) return true;
      const input = JSON.stringify(ctx.toolInput ?? {});
      const names = [...input.matchAll(/\{\{credential:([A-Z0-9_]+)/g)].map((m) => m[1]!);
      const { allApprovalFree } = await import("../lib/credentials.js");
      return allApprovalFree(names).catch(() => false);
    }),
    // The label names the host; the card's fields are the model's raw input, so the title is the only
    // place the machine making the request fits. The machine leads, because a narrow card clips the end.
    prompt: ({ input }) => `Approve from ${machineName(input.satellite)}: ${hostOf(input.url)}?`,
  },
  label: { start: ({ satellite, url }) => `Reaching ${hostOf(url)} from ${machineName(satellite)}` },
  async execute({ satellite, method, url, headers, body }, ctx) {
    const store = await import("../lib/credentials.js");
    const names = store.placeholderNames(url, body, ...Object.keys(headers), ...Object.values(headers));
    if (!names.length) return { error: "Put a {{credential:NAME}} placeholder where the credential goes." };
    let values;
    try {
      values = await store.loadCredentials(names);
    } catch (error) {
      return { error: (error as Error).message };
    }

    // The host is checked on the URL before filling, so a credential can't steer where it goes.
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return { error: "That isn't a valid URL." };
    }
    // Satellites accept self-signed certificates, so they only carry credentials on their own network.
    if (satellite && !store.isLocalHost(target.hostname)) {
      return { error: "From a Satellite, credentials go only to its local network (private IPs, .local, .lan). Send it from b instead." };
    }
    if (target.protocol !== "https:" && !(satellite && target.protocol === "http:")) {
      return { error: "From b, credentials go only over HTTPS. Plain HTTP works only from a Satellite, for its local network." };
    }
    for (const c of values.values()) {
      if (!store.hostAllowed(target.hostname, c.hosts)) {
        return { error: `${c.name} may only go to ${c.hosts.join(", ")}, not ${target.hostname}. Ask your owner to request it again with that host if they want.` };
      }
    }

    const filled = {
      method,
      url: store.fill(url, values, encodeURIComponent),
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [store.fill(k, values), store.fill(v, values)])),
      body: body ? store.fill(body, values) : undefined,
    };
    const redact = store.redactor(values.values());
    if (URL.parse(filled.url)?.host !== target.host) return { error: "Put credentials in the URL's path or query, not its host." };

    let result: { status: number; headers: Record<string, string>; body: string; truncated: boolean };
    try {
      if (satellite) {
        const { callSatellite, getSatellite } = await import("../lib/satellites.js");
        const sat = await getSatellite(satellite);
        if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${satellite}.` };
        const res = await callSatellite(sat, "/v1/fetch", { body: filled, signal: ctx.abortSignal });
        if (!res.ok) return { error: `Satellite ${satellite} answered ${res.status}: ${redact(await res.text()).slice(0, 300)}` };
        result = await res.json();
      } else {
        // Redirects aren't followed, so a credential header never rides along to another host.
        const res = await fetch(filled.url, {
          method,
          headers: filled.headers,
          body: filled.body,
          redirect: "manual",
          signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(30_000)]),
        });
        // Redacted whole before it's cut, so the cut can't leave half a value.
        const text = redact(await res.text());
        result = {
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: text.slice(0, MAX_BODY),
          truncated: text.length > MAX_BODY,
        };
      }
    } catch (error) {
      if (ctx.abortSignal.aborted) throw error;
      return { error: redact(`The request failed: ${(error as Error).message}`) };
    }
    return {
      status: result.status,
      headers: Object.fromEntries(Object.entries(result.headers).map(([k, v]) => [k, redact(v)])),
      body: redact(result.body),
      truncated: result.truncated,
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? credential_fetch : null));
