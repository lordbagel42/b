import { timingSafeEqual } from "node:crypto";

import { DELETE, GET, PATCH, POST, PUT, defineChannel } from "eve/channels";
import { inspector } from "@vercel/board/inspect";

import { team } from "../lib/board.js";

// The Vercel Board inspector, served by b so the owner can open the team's board from any browser.
// Every request acts as b's deployment, so only the owner gets in: opening
// /eve/v1/inspect?key=<B_BOARD_INSPECTOR_KEY> once sets a cookie, and nothing passes without it.

const BASE = "/eve/v1/inspect";
const COOKIE = "b_inspect";
const key = () => process.env.B_BOARD_INSPECTOR_KEY ?? "";

const same = (given: string) => {
  const secret = key();
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
};

const cookie = (request: Request) =>
  request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1) ?? "";

let inspect: ((request: Request) => Promise<Response>) | null = null;

async function handle(request: Request) {
  const url = new URL(request.url);
  const given = url.searchParams.get("key");
  if (given !== null) {
    if (!same(given)) return new Response("not found", { status: 404 });
    url.searchParams.delete("key");
    return new Response(null, {
      status: 303,
      headers: {
        location: url.pathname + url.search,
        "set-cookie": `${COOKIE}=${encodeURIComponent(given)}; Path=${BASE}; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}`,
        "cache-control": "no-store",
      },
    });
  }
  let credential: string;
  try {
    credential = decodeURIComponent(cookie(request));
  } catch {
    return new Response("not found", { status: 404 });
  }
  if (!same(credential)) return new Response("not found", { status: 404 });
  if (url.pathname === `${BASE}/performance`) {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
    const { performanceSummary } = await import("../lib/performance.js");
    const { performancePage } = await import("../lib/performance-page.js");
    const summary = await performanceSummary().catch(() => null);
    return new Response(performancePage(summary), {
      status: summary ? 200 : 503,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    });
  }
  inspect ??= inspector({ board: team, basePath: BASE });
  return inspect(request);
}

// eve matches whole segments only, so declare the inspector's paths at every depth it uses: the
// page, its bundle, its client-side views, and the board API it proxies under /board/*.
const paths = Array.from({ length: 9 }, (_, depth) => [BASE, ...Array.from({ length: depth }, (_, i) => `:p${i}`)].join("/"));

export default defineChannel({
  routes: paths.flatMap((path) => [GET, POST, PATCH, PUT, DELETE].map((method) => method(path, handle))),
});
