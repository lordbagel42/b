#!/usr/bin/env bun
// b's Satellite: a dedicated machine b fully controls. `pair` registers it with b,
// and `serve` exposes exec, files, and fetch to b through a Cloudflare tunnel.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces } from "node:os";
import { dirname } from "node:path";

const CONFIG_DIR = process.env.B_SATELLITE_DIR ?? "/etc/b-satellite";
const CONFIG = `${CONFIG_DIR}/config.json`;
const PORT = 8790;
const MAX_FETCH_BODY = 1_000_000;
const SETSID = Bun.which("setsid") ?? "/usr/bin/setsid";

type Config = { b: string; id: string; name: string; secret: string; labels: string[] };

const [command = "serve", ...args] = process.argv.slice(2);
if (command === "pair") await pair(args);
else if (command === "serve") await serve();
else {
  console.error("usage: satellite pair [--name NAME] [--labels a,b] [--b URL] | satellite serve");
  process.exit(2);
}

function flag(args: string[], name: string) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function subnets() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => a!.cidr!);
}

async function hasDocker() {
  return new Promise<boolean>((resolve) =>
    spawn("docker", ["version"], { stdio: "ignore" }).on("exit", (c) => resolve(c === 0)).on("error", () => resolve(false)),
  );
}

async function pair(args: string[]) {
  const b = (flag(args, "b") ?? "https://b.raygen.dev").replace(/\/$/, "");
  const name = flag(args, "name") ?? hostname();
  const labels = (flag(args, "labels") ?? "").split(",").filter(Boolean);
  const secret = randomBytes(32).toString("hex");
  const res = await fetch(`${b}/eve/v1/satellite/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, labels, secret, info: await info(name, labels) }),
  });
  const body = (await res.json()) as { id?: string; code?: string; poll?: string; error?: string };
  if (!res.ok || !body.id) throw new Error(`pairing request failed: ${body.error ?? res.status}`);
  console.log(`\nPairing code: ${body.code}\nb sent its owner a card. Tap Pair there if the code matches.\n`);

  for (;;) {
    await Bun.sleep(3000);
    const poll = await fetch(`${b}/eve/v1/satellite/pair/${body.id}`, { headers: { authorization: `Bearer ${secret}` } });
    const state = (await poll.json()) as { status: string; tunnelToken?: string; hostname?: string };
    if (state.status === "pending" || state.status === "pairing") continue;
    if (state.status !== "paired" || !state.tunnelToken) throw new Error(`pairing ${state.status}`);
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    const config: Config = { b, id: body.id, name, secret, labels };
    await writeFile(CONFIG, JSON.stringify(config, null, 2), { mode: 0o600 });
    await writeFile(`${CONFIG_DIR}/tunnel.env`, `TUNNEL_TOKEN=${state.tunnelToken}\n`, { mode: 0o600 });
    console.log(`Paired as ${name}, reachable by b at ${state.hostname}.`);
    return;
  }
}

async function info(name: string, labels: string[]) {
  return { name, labels, hostname: hostname(), arch: process.arch, subnets: subnets(), docker: await hasDocker(), version: 2 };
}

async function serve() {
  const config = JSON.parse(await readFile(CONFIG, "utf8")) as Config;
  const secret = Buffer.from(config.secret);
  const authorized = (req: Request) => {
    const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    return given.length === secret.length && timingSafeEqual(given, secret);
  };

  Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 0, // commands can stream for a long time
    async fetch(req) {
      if (!authorized(req)) return new Response("unauthorized", { status: 401 });
      const path = new URL(req.url).pathname;
      try {
        if (req.method === "GET" && path === "/v1/info") return Response.json(await info(config.name, config.labels));
        if (req.method !== "POST") return new Response("not found", { status: 404 });
        const body = (await req.json()) as any;
        if (path === "/v1/exec") return exec(body, req.signal);
        if (path === "/v1/files/read") return read(body.path);
        if (path === "/v1/files/write") {
          for (const f of body.files as { path: string; content: string }[]) {
            await mkdir(dirname(f.path), { recursive: true });
            await writeFile(f.path, Buffer.from(f.content, "base64"));
          }
          return Response.json({ ok: true });
        }
        if (path === "/v1/files/remove") {
          await rm(body.path, { force: !!body.force, recursive: !!body.recursive });
          return Response.json({ ok: true });
        }
        if (path === "/v1/fetch") return proxy(body);
        if (path === "/v1/jobs") return Response.json(await startJob(body));
        if (path === "/v1/jobs/status") return jobStatus(body.id);
        if (path === "/v1/jobs/kill") return Response.json({ killed: await killJob(body.id) });
        if (path === "/v1/scan") return Response.json(await scan());
        return new Response("not found", { status: 404 });
      } catch (error) {
        return Response.json({ error: String((error as Error).message ?? error) }, { status: 500 });
      }
    },
  });
  console.log(`satellite ${config.name} listening on 127.0.0.1:${PORT}`);
}

// Long jobs run detached from the daemon, so they survive daemon restarts and the request that started
// them. Each job keeps its output in its own directory and POSTs its exit code to `callback` when it ends.
const JOBS = process.env.B_SATELLITE_JOBS ?? "/var/lib/b-satellite/jobs";
const JOB_RUNNER = `#!/bin/bash
cd "$(cat "$JOB_DIR/cwd")" 2>/dev/null || cd "$JOB_DIR"
bash -lc "$(cat "$JOB_DIR/command")" >"$JOB_DIR/out" 2>"$JOB_DIR/err" </dev/null
echo $? >"$JOB_DIR/exit.tmp" && mv "$JOB_DIR/exit.tmp" "$JOB_DIR/exit"
date -u +%FT%TZ >"$JOB_DIR/ended"
if [ -s "$JOB_DIR/callback" ]; then
  curl -fsS --retry 8 --retry-all-errors --retry-delay 15 -m 30 -X POST -H 'content-type: application/json' \\
    -d "{\\"id\\":\\"$(basename "$JOB_DIR")\\",\\"exitCode\\":$(cat "$JOB_DIR/exit")}" "$(cat "$JOB_DIR/callback")" >/dev/null 2>&1
fi
`;
const jobId = (id: unknown) => {
  if (typeof id !== "string" || !/^job_[0-9a-f]{16}$/.test(id)) throw new Error("invalid job id");
  return `${JOBS}/${id}`;
};

async function startJob(body: { command: string; cwd?: string; env?: Record<string, string>; callback?: string }) {
  const id = `job_${randomBytes(8).toString("hex")}`;
  const dir = `${JOBS}/${id}`;
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/command`, body.command);
  await writeFile(`${dir}/cwd`, body.cwd ?? dir);
  await writeFile(`${dir}/callback`, body.callback ?? "");
  await writeFile(`${dir}/run.sh`, JOB_RUNNER, { mode: 0o755 });
  await writeFile(`${dir}/started`, new Date().toISOString());
  const { PATH: _path, HOME: _home, USER: _user, ...env } = body.env ?? {};
  // detached starts a new session, so the runner leads its own process group.
  const child = spawn(`${dir}/run.sh`, [], {
    cwd: dir,
    env: { ...process.env, AI_AGENT: "eve", ...env, JOB_DIR: dir },
    stdio: "ignore",
    detached: true,
  });
  await writeFile(`${dir}/pid`, String(child.pid));
  child.unref();
  return { id, dir };
}

async function tail(path: string, bytes = 16_000) {
  const file = Bun.file(path);
  if (!(await file.exists())) return { text: "", size: 0 };
  const size = file.size;
  return { text: await file.slice(Math.max(0, size - bytes)).text(), size };
}

async function jobStatus(id: string) {
  const dir = jobId(id);
  if (!(await stat(dir).catch(() => null))) return Response.json({ error: "no such job" }, { status: 404 });
  const text = (name: string) => readFile(`${dir}/${name}`, "utf8").then((t) => t.trim()).catch(() => null);
  const exit = await text("exit");
  const [stdout, stderr] = await Promise.all([tail(`${dir}/out`), tail(`${dir}/err`)]);
  return Response.json({
    id,
    dir,
    running: exit === null,
    exitCode: exit === null ? null : Number(exit),
    startedAt: await text("started"),
    endedAt: await text("ended"),
    stdout: stdout.text,
    stdoutBytes: stdout.size,
    stderr: stderr.text,
    stderrBytes: stderr.size,
  });
}

async function killJob(id: string) {
  const pid = Number(await readFile(`${jobId(id)}/pid`, "utf8").catch(() => "0"));
  if (!pid) return false;
  try {
    process.kill(-pid, "SIGTERM"); // the runner leads its own process group
    const dir = jobId(id);
    if (!(await stat(`${dir}/exit`).catch(() => null))) {
      await writeFile(`${dir}/exit`, "143");
      await writeFile(`${dir}/ended`, new Date().toISOString());
    }
    return true;
  } catch {
    return false;
  }
}

// A fixed network survey for b's collectors: this machine's listening services, its LAN neighbors,
// and which common service ports those neighbors answer on.
const PORTS = [22, 53, 80, 443, 445, 1883, 3000, 5000, 5432, 6443, 8000, 8006, 8080, 8123, 8443, 9000, 9090, 9100, 32400];
const HTTP_PORTS = new Set([80, 443, 3000, 5000, 8000, 8006, 8080, 8123, 8443, 9000, 9090]);

// A Satellite on a network it must not sweep (a VPS, where scanning the provider's neighbors breaks their
// AUP) can turn the survey off: create this empty file. B_SATELLITE_ALLOW_SCAN=1 overrides it explicitly.
const SCAN_MARKER = "/var/lib/b-satellite/no-scan";

async function run(cmd: string[]) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out;
}

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>) {
  const results: R[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const n = i++;
        results[n] = await fn(items[n]!);
      }
    }),
  );
  return results;
}

function portOpen(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 500);
    Bun.connect({
      hostname: host,
      port,
      socket: {
        open(s) {
          clearTimeout(timer);
          s.end();
          resolve(true);
        },
        error() {},
        data() {},
      },
    }).catch(() => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function httpBanner(host: string, port: number) {
  const scheme = port === 443 || port === 8443 || port === 8006 ? "https" : "http";
  try {
    const res = await fetch(`${scheme}://${host}:${port}/`, {
      signal: AbortSignal.timeout(2000),
      redirect: "manual",
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    const html = (await res.text()).slice(0, 20_000);
    const title = html.match(/<title[^>]*>([^<]{0,120})/i)?.[1]?.trim();
    return { status: res.status, server: res.headers.get("server") ?? undefined, title, location: res.headers.get("location") ?? undefined };
  } catch {
    return null;
  }
}

async function scan() {
  if (process.env.B_SATELLITE_ALLOW_SCAN !== "1" && existsSync(SCAN_MARKER)) {
    // Scanning is off here (see SCAN_MARKER). Answer in the usual shape with nothing found, so b's
    // collector clears what it indexed before instead of treating this as a failure.
    return { at: new Date().toISOString(), scanning: "disabled", hosts: [], listening: [] };
  }
  // Wake up the local /24 so the neighbor table is complete. Wider subnets are left alone.
  const own = subnets()[0]?.split("/")[0];
  if (own) {
    const base = own.split(".").slice(0, 3).join(".");
    const hosts = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
    await pool(hosts, 64, (h) => run(["ping", "-c", "1", "-W", "1", h]).catch(() => ""));
  }
  const neigh = JSON.parse((await run(["ip", "-j", "-4", "neigh", "show"])) || "[]") as {
    dst: string;
    lladdr?: string;
    state?: string[];
  }[];
  const live = neigh.filter((n) => n.lladdr && !n.state?.includes("FAILED") && !n.state?.includes("INCOMPLETE"));
  const hosts = await pool(live.slice(0, 128), 8, async (n) => {
    const open = (await pool(PORTS, 8, async (p) => ((await portOpen(n.dst, p)) ? p : null))).filter((p) => p !== null);
    const http = Object.fromEntries(
      (await Promise.all(open.filter((p) => HTTP_PORTS.has(p)).map(async (p) => [p, await httpBanner(n.dst, p)] as const))).filter(
        ([, b]) => b,
      ),
    );
    const name = (await run(["getent", "hosts", n.dst]).catch(() => "")).trim().split(/\s+/)[1];
    return { ip: n.dst, mac: n.lladdr, name, open, http };
  });
  const listening = (await run(["ss", "-Htlnp"]))
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const cols = l.trim().split(/\s+/);
      return { address: cols[3], process: cols.slice(5).join(" ").match(/"([^"]+)"/)?.[1] };
    });
  return { at: new Date().toISOString(), self: await info("", []), listening, hosts };
}

async function read(path: string) {
  const s = await stat(path).catch(() => null);
  if (!s) return new Response(null, { status: 404 });
  if (s.isDirectory()) return Response.json({ error: `${path} is a directory` }, { status: 400 });
  return new Response(Bun.file(path));
}

// Streams NDJSON: {"o":b64} for stdout, {"e":b64} for stderr, then {"x":exitCode}.
function exec(body: { command: string; cwd?: string; env?: Record<string, string> }, signal: AbortSignal) {
  // eve's per-call env can carry another machine's PATH and HOME, so this machine's own values win.
  const { PATH: _path, HOME: _home, USER: _user, ...env } = body.env ?? {};
  // setsid puts the command in its own process group, so aborting kills the whole tree.
  const child = spawn(SETSID, ["bash", "-lc", body.command], {
    cwd: body.cwd,
    env: { ...process.env, AI_AGENT: "eve", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const killTree = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  signal.addEventListener("abort", killTree);
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        let open = true;
        const line = (o: object) => open && controller.enqueue(encoder.encode(JSON.stringify(o) + "\n"));
        const end = (code: number) => {
          line({ x: code });
          if (open) controller.close();
          open = false;
        };
        child.stdout.on("data", (d: Buffer) => line({ o: d.toString("base64") }));
        child.stderr.on("data", (d: Buffer) => line({ e: d.toString("base64") }));
        child.on("error", (e) => {
          line({ e: Buffer.from(String(e)).toString("base64") });
          end(127);
        });
        child.on("close", (code, sig) => end(code ?? (sig ? 128 : 1)));
        signal.addEventListener("abort", () => (open = false));
      },
      cancel() {
        killTree();
      },
    }),
    { headers: { "content-type": "application/x-ndjson" } },
  );
}

async function proxy(body: { url: string; method?: string; headers?: Record<string, string>; body?: string }) {
  const res = await fetch(body.url, {
    method: body.method ?? "GET",
    headers: body.headers,
    body: body.body,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    tls: { rejectUnauthorized: false }, // homelab devices mostly use self-signed certificates
  } as RequestInit);
  const bytes = Buffer.from(await res.arrayBuffer());
  return Response.json({
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: bytes.subarray(0, MAX_FETCH_BODY).toString("utf8"),
    truncated: bytes.length > MAX_FETCH_BODY,
  });
}
