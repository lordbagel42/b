import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { hostOf, machineName } from "../lib/satellites/satellite-name.js";

const satellite_fetch = defineTool({
  description: `Send an HTTP request from one of your Satellites, so you can reach devices and services on its network, such as a printer, Home Assistant, or the Proxmox API. Self-signed certificates are accepted. Returns status, headers, and up to 1 MB of body text.`,
  inputSchema: z.object({
    satellite: z.string().describe("The Satellite's name."),
    url: z.string().url(),
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
  }),
  availableInSubagents: false,
  label: { start: ({ satellite, url }) => `Reaching ${hostOf(url)} from ${machineName(satellite)}` },
  async execute({ satellite, ...request }, ctx) {
    const { callSatellite, getSatellite } = await import("../lib/satellites/satellites.js");
    const sat = await getSatellite(satellite);
    if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${satellite}.` };
    const res = await callSatellite(sat, "/v1/fetch", { body: request, signal: ctx.abortSignal });
    if (!res.ok) return { error: `Satellite ${satellite} answered ${res.status}: ${(await res.text()).slice(0, 300)}` };
    return await res.json();
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? satellite_fetch : null));
