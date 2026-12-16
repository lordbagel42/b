// Runs a source's listener on a Satellite as a durable job. The listener is code b wrote that prints one
// JSON object per event on stdout; forward.mjs (below) batches those lines and posts them to b. A bash
// loop restarts the pair when either exits, and the sources schedule restarts the job when b stops
// hearing from it, such as after the Satellite reboots.
import type { Source } from "./sources.js";

const DIR = "/var/lib/b-satellite/sources";
/** Heartbeats stop when the listener has printed nothing (not even a blank keepalive line) for this long. */
const QUIET_MS = 5 * 60_000;
/** A listener b hasn't heard from for this long is restarted. */
export const STALE_MS = 10 * 60_000;

const RUN: Record<NonNullable<Source["language"]>, [file: string, command: string]> = {
  typescript: ["listener.ts", "bun listener.ts"],
  python: ["listener.py", "python3 -u listener.py"],
  bash: ["listener.sh", "bash listener.sh"],
};

// Plain JavaScript so it runs under bun or node. Batches up to 200 lines or 512 KB, flushes every 3 s,
// and retries with backoff. It heartbeats (an empty post) each minute only while the listener has
// printed something lately, so a crash-looping or wedged listener goes quiet and gets restarted.
export const FORWARDER = `const url = process.env.B_SOURCE_URL, token = process.env.B_SOURCE_TOKEN;
const QUIET_MS = ${QUIET_MS}, MAX_QUEUED = 20000;
let batch = [], bytes = 0, queued = 0, lastLine = 0, chain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function post(lines) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/x-ndjson" }, body: lines.join("\\n") });
      if (res.ok) return;
      if (res.status !== 429 && res.status < 500) return console.error("b refused a batch: " + res.status + " " + (await res.text()).slice(0, 300));
    } catch (e) { console.error("posting to b failed: " + e); }
    await sleep(Math.min(60000, 1000 * 2 ** attempt));
  }
}
function send(lines) {
  if (queued + lines.length > MAX_QUEUED) return console.error("b is unreachable; dropped " + lines.length + " events");
  queued += lines.length;
  chain = chain.then(() => post(lines)).finally(() => (queued -= lines.length));
}
function flush() { if (batch.length) { send(batch); batch = []; bytes = 0; } }
setInterval(flush, 3000);
setInterval(() => { if (Date.now() - lastLine < QUIET_MS) send([]); }, 60000);
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    lastLine = Date.now();
    if (!line) continue;
    try { JSON.parse(line); } catch { console.error("not JSON, skipped: " + line.slice(0, 200)); continue; }
    if (bytes + line.length > 512000) flush();
    batch.push(line); bytes += line.length + 1;
    if (batch.length >= 200) flush();
  }
});
process.stdin.on("end", async () => { flush(); await chain; process.exit(0); });
`;

/** The job's script: keep listener.log under 1 MB, run the pair, and start again 10 s after it ends. */
export function loopScript(language: NonNullable<Source["language"]>) {
  const [, command] = RUN[language];
  return `while true; do
  if [ -f listener.log ] && [ $(stat -c %s listener.log) -gt 1000000 ]; then tail -c 200000 listener.log > listener.log.tmp && mv listener.log.tmp listener.log; fi
  echo "[$(date -u +%FT%TZ)] starting" >> listener.log
  ${command} 2>> listener.log | bun forward.mjs >> listener.log 2>&1
  echo "[$(date -u +%FT%TZ)] exited, restarting in 10s" >> listener.log
  sleep 10
done`;
}

async function satelliteFor(source: Source) {
  const { getSatellite } = await import("./satellites.js");
  const sat = source.satellite ? await getSatellite(source.satellite) : null;
  if (!sat || sat.status !== "paired") throw new Error(`There's no paired Satellite named ${source.satellite}.`);
  return sat;
}

async function call(source: Source, path: string, body: unknown) {
  const { callSatellite } = await import("./satellites.js");
  const sat = await satelliteFor(source);
  const res = await callSatellite(sat, path, { body, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Satellite ${sat.name} answered ${path} with ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json() as Promise<any>;
}

/** Stops the source's current job. Throws when the Satellite can't be reached, so a restart never leaves two running. */
export async function stopListener(source: Source) {
  if (source.jobId) await call(source, "/v1/jobs/kill", { id: source.jobId });
}

/** Writes the listener and forwarder to the Satellite and starts a fresh job, stopping the old one first. Returns the job ID. */
export async function startListener(source: Source & { nonce: string }) {
  if (source.kind !== "listener" || !source.language || !source.code) throw new Error(`${source.name} has no listener to run.`);
  const { ingestUrl, sourceToken } = await import("./sources.js");
  const { loadCredentials } = await import("../atlas/credentials.js");
  const dir = `${DIR}/${source.name}`;
  const [file] = RUN[source.language];
  const values = await loadCredentials(source.credentials);
  await stopListener(source);
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await call(source, "/v1/files/write", {
    files: [
      { path: `${dir}/${file}`, content: b64(source.code) },
      { path: `${dir}/forward.mjs`, content: b64(FORWARDER) },
    ],
  });
  const job = (await call(source, "/v1/jobs", {
    command: loopScript(source.language),
    cwd: dir,
    env: {
      ...Object.fromEntries([...values.values()].map((c) => [c.name, c.value])),
      B_SOURCE_NAME: source.name,
      B_SOURCE_URL: ingestUrl(source.name),
      B_SOURCE_TOKEN: sourceToken(source.name, source.nonce),
    },
  })) as { id: string };
  return job.id;
}

/** The job's state and the tail of listener.log, with every stored credential blanked out. */
export async function listenerStatus(source: Source) {
  const status = source.jobId
    ? await call(source, "/v1/jobs/status", { id: source.jobId }).catch((e) => ({ error: String(e.message ?? e) }))
    : null;
  const { callSatellite } = await import("./satellites.js");
  const sat = await satelliteFor(source);
  const res = await callSatellite(sat, "/v1/files/read", {
    body: { path: `${DIR}/${source.name}/listener.log` },
    signal: AbortSignal.timeout(20_000),
  });
  const text = res.ok ? (await res.text()).slice(-6000) : "";
  const redact = await (await import("../atlas/credentials.js")).redactAll();
  return { running: status && !("error" in status) ? status.running : null, log: redact(text) };
}

/** Restarts every listener b hasn't heard from lately. Run by the sources schedule. */
export async function superviseListeners() {
  const { getSource, listSources, setHealth, updateSource } = await import("./sources.js");
  for (const s of await listSources()) {
    if (s.kind !== "listener") continue;
    const heard = Math.max(s.lastSeenAt ? Date.parse(s.lastSeenAt) : 0, Date.parse(s.createdAt));
    if (s.jobId && Date.now() - heard < STALE_MS) continue;
    try {
      const full = (await getSource(s.name))!;
      const jobId = await startListener(full);
      await updateSource(s.name, {
        jobId,
        lastError: `restarted ${new Date().toISOString()}: nothing heard for ${Math.round((Date.now() - heard) / 60_000)} min`,
      });
    } catch (error) {
      await setHealth(s.name, `restart failed ${new Date().toISOString()}: ${(error as Error).message}`.slice(0, 500));
    }
  }
}
