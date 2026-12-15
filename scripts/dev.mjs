// Runs b locally with real models and a throwaway database: an in-process Postgres (PGlite with
// pgvector, kept under .eve/pglite) and AI Gateway access through a development OIDC token minted
// from VERCEL_TOKEN. No production data is read or written. Extra arguments go to `eve dev`.
//   pnpm dev:local                 # the eve TUI
//   pnpm dev:local --no-ui         # just the server; talk to it with `eve remote connect -u http://127.0.0.1:2000`
//   B_DEV_DB=memory:// pnpm dev:local   # start from an empty database every time
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";

const PROJECT = "prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc";
const TEAM = "team_sQqIIVtfELXBYG1ZY4aHqpDb";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// AI Gateway accepts the project's OIDC token. A development token never acts as production.
async function gatewayEnv() {
  if (process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN) return {};
  if (!process.env.VERCEL_TOKEN) {
    console.warn("No VERCEL_TOKEN, AI_GATEWAY_API_KEY or VERCEL_OIDC_TOKEN: model calls will fail. `eve link` pulls credentials too.");
    return {};
  }
  const response = await fetch(
    `https://api.vercel.com/v1/projects/${PROJECT}/token?source=vercel-oidc-refresh&teamId=${TEAM}&target=development`,
    { method: "POST", headers: { authorization: `Bearer ${process.env.VERCEL_TOKEN}` } },
  );
  if (!response.ok) throw new Error(`Couldn't mint a development OIDC token: ${response.status}`);
  return { VERCEL_OIDC_TOKEN: (await response.json()).token };
}

const { PGlite } = await import("@electric-sql/pglite");
const { vector } = await import("@electric-sql/pglite/vector");
const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");

const dataDir = process.env.B_DEV_DB ?? ".eve/pglite";
if (!dataDir.includes("://")) mkdirSync(dataDir, { recursive: true });
const db = await PGlite.create(dataDir, { extensions: { vector } });
await db.exec("create extension if not exists vector");
const port = await freePort();
const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 20 });
await server.start();

const env = {
  ...process.env,
  ...(await gatewayEnv()),
  POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
  // Placeholders for modules that refuse to load without them; they never reach a real service.
  PHOTON_PROJECT_ID: process.env.PHOTON_PROJECT_ID ?? "local-placeholder",
  PHOTON_API_KEY: process.env.PHOTON_API_KEY ?? "local-placeholder",
  B_VOICE_TOKEN: process.env.B_VOICE_TOKEN_LOCAL ?? "local",
};
console.log(`database: ${dataDir} on 127.0.0.1:${port} (voice token "${env.B_VOICE_TOKEN}")`);

const eve = spawn("node_modules/.bin/eve", ["dev", ...process.argv.slice(2)], { env, stdio: "inherit" });
const stop = async (code) => {
  await server.stop().catch(() => {});
  await db.close().catch(() => {});
  process.exit(code ?? 0);
};
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => eve.kill(signal));
eve.on("exit", (code) => stop(code));
