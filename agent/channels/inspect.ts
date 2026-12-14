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

const VOICE = `${BASE}/voice`;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

async function voice(request: Request, url: URL) {
  const headers = {
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "same-origin",
    "x-content-type-options": "nosniff",
  };
  const missing = () => new Response(null, { status: 404, headers });
  const denied = (allow: string) => new Response(null, { status: 405, headers: { ...headers, allow } });
  try {
    const archive = await import("../lib/voice-archive.js");
    if (url.pathname === VOICE) {
      if (request.method !== "GET") return denied("GET");
      const recording = url.searchParams.get("recording");
      const before = url.searchParams.get("before");
      if (recording !== null && !uuid.test(recording)) return missing();
      if (before !== null && (!/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n)) return missing();
      const { clips, nextBefore } = await archive.listVoiceClips(recording, before);
      return Response.json(
        { clips: clips.map((clip) => ({ ...clip, audioUrl: `${VOICE}/${clip.recording}/${clip.position}.wav` })), nextBefore },
        { headers },
      );
    }
    const parts = url.pathname.slice(VOICE.length + 1).split("/");
    const [recording, file] = parts;
    if (!uuid.test(recording)) return missing();
    if (parts.length === 1) {
      if (request.method !== "DELETE") return denied("DELETE");
      if (request.headers.has("origin") && request.headers.get("origin") !== url.origin) return missing();
      await archive.deleteVoiceRecording(recording);
      return new Response(null, { status: 204, headers });
    }
    if (parts.length !== 2 || !/^[1-9]\d{0,8}\.wav$/.test(file)) return missing();
    if (request.method !== "GET") return denied("GET");
    const wav = await archive.voiceWav(recording, Number.parseInt(file, 10));
    if (!wav) return missing();
    return new Response(Buffer.from(wav), { headers: { ...headers, "content-type": "audio/wav", "content-length": String(wav.length) } });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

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
  if (url.pathname === VOICE || url.pathname.startsWith(`${VOICE}/`)) return voice(request, url);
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
