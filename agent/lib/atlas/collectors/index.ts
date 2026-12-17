import { record, recordFailure, type Found } from "../atlas.js";

/** Runs every collector once and records what each found. One failing source never blocks the others. */
export async function collectAll() {
  const { listSatellites, pingSatellite } = await import("../../satellites/satellites.js");
  const jobs: [string, () => Promise<Found[]>][] = [
    ["cloudflare", async () => (await import("./cloudflare.js")).collect()],
    ["github", async () => (await import("./github.js")).collect()],
    ["atom", async () => (await import("./atom.js")).collect()],
    ["home-assistant", async () => (await import("./home-assistant.js")).collect()],
    ["executor", async () => (await import("./mcp.js")).collectExecutorApps()],
    ["credentials", async () => (await import("./mcp.js")).collectCredentials()],
  ];
  // Executor's own tools are only search and call; its apps above are what it can do.
  const { mcpServers } = await import("../../mcp-servers.js");
  for (const server of Object.keys(mcpServers) as (keyof typeof mcpServers)[]) {
    if (server !== "executor") jobs.push([`mcp:${server}`, async () => (await import("./mcp.js")).collectTools(server)]);
  }
  if (process.env.AMP_ATLAS_TOKEN) jobs.push(["amp", async () => (await import("./amp.js")).collect()]);
  if (process.env.VERCEL_ATLAS_TOKEN) jobs.push(["vercel", async () => (await import("./vercel.js")).collect()]);
  for (const sat of await listSatellites()) {
    jobs.push([
      `satellite:${sat.name}`,
      async () => {
        if (!(await pingSatellite(sat))) throw new Error(`Satellite ${sat.name} is offline`);
        return (await import("./satellites.js")).collect(sat);
      },
    ]);
  }
  const results = await Promise.all(
    jobs.map(async ([source, collect]) => {
      try {
        return { source, ok: true, ...(await record(source, await collect())) };
      } catch (error) {
        await recordFailure(source, error);
        return { source, ok: false, error: String((error as Error).message ?? error) };
      }
    }),
  );
  return results;
}
