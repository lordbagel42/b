// Run only from a separately pinned, trusted installation. This is not an eve tool.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import pg from "pg";
import { monitor, work, type Evidence, type Phase } from "./factory.js";
import { ask } from "./model.js";
import * as host from "./host.js";
import { digest, sha } from "./pilot.js";

function required(key: string) {
  const value = process.env[`B_REPAIR_${key}`];
  if (!value) throw Error("missing configuration");
  return value;
}

async function observe() {
  const domain = required("DOMAIN");
  if (!/^[a-z0-9.-]+$/.test(domain)) throw Error("bad domain");
  const options = () => ({ signal: AbortSignal.timeout(10_000), redirect: "error" as const, cache: "no-store" as const });
  async function serving() {
    const url = `https://api.vercel.com/v13/deployments/${domain}?teamId=${encodeURIComponent(required("TEAM"))}`;
    const result = await fetch(url, { ...options(), headers: { authorization: `Bearer ${required("VERCEL_READ_TOKEN")}` } });
    if (!result.ok) throw Error("unknown deployment");
    const d = await result.json();
    if (
      d.projectId !== required("PROJECT") ||
      d.target !== "production" ||
      d.readyState !== "READY" ||
      !Array.isArray(d.alias) ||
      !d.alias.includes(domain) ||
      !sha(d.meta?.githubCommitSha)
    )
      throw Error("unknown deployment");
    return d.meta.githubCommitSha as string;
  }
  const live = await serving();
  const smoke = await fetch(`https://${domain}/eve/v1/routines/health?probe=${Date.now()}`, options());
  if (live !== (await serving())) throw Error("alias moved");
  return { live, smoke: smoke.status === 200 && (await smoke.text()) === "ok" ? true : smoke.status >= 500 ? false : null };
}

async function run(mode: string | undefined) {
  if (mode !== "work" && mode !== "monitor") throw Error("expected work or monitor");
  const watching = mode === "monitor";
  const dir = required("CONTROL_DIR");
  const alert = new URL(required("ALERT_URL"));
  if (alert.protocol !== "https:" || !dir.startsWith("/")) throw Error("invalid configuration");
  for (const k of ["DOMAIN", "VERCEL_READ_TOKEN", "TEAM", "PROJECT"]) required(k);
  const image = watching ? "" : required("IMAGE");
  if (!watching && (!/^sha256:[0-9a-f]{64}$/.test(image) || digest(required("TOKEN_PASS_KEY")) !== required("TOKEN_PASS_SHA256")))
    throw Error("invalid configuration");
  const heartbeat = `${dir}/heartbeat`;
  function enabled() {
    try {
      return (
        readFileSync(`${dir}/${mode}`, "utf8").trim() === "enabled" &&
        (watching || (readFileSync(`${dir}/monitor`, "utf8").trim() === "enabled" && Date.now() - statSync(heartbeat).mtimeMs < 180_000))
      );
    } catch {
      return false;
    }
  }
  if (!watching && !enabled()) return;
  const db = new pg.Client({ connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 10_000, query_timeout: 15_000 });
  await db.connect();
  try {
    if (watching && enabled()) writeFileSync(heartbeat, "ok");
    // Session lease: a crash releases the lock, never the durable intent or spend.
    if (!(await db.query("select pg_try_advisory_lock(19501800) as acquired")).rows[0].acquired) return;
    const job = (
      await db.query(`select report_id,source_sha,fixture,phase,evidence from b_repair
      where phase in ('queued','running','watch','recovering','recovered','halt','not-live')
      order by case phase when 'recovering' then 0 when 'watch' then 1 when 'running' then 3 when 'queued' then 4 else 2 end,
        updated_at, report_id limit 1`)
    ).rows[0];
    if (
      !job ||
      !["queued", "running", "watch", "recovering"].includes(job.phase) ||
      watching !== ["watch", "recovering"].includes(job.phase)
    )
      return;
    const e: Evidence = job.phase === "queued" ? { usage: [], started: Date.now(), rejected: 0 } : job.evidence;
    let phase: Phase = job.phase;
    async function save(next: Phase) {
      const status = next === "shipped" ? "shipped" : ["running", "watch"].includes(next) ? "open" : "needs-info";
      const updated = await db.query(
        `with saved as (
        update b_repair set phase=$2, evidence=$3, updated_at=now() where report_id=$1 and phase=$4 returning report_id
      ) update b_report set status=$5,note=$6,updated_at=now() where id in (select report_id from saved) and delivery='factory'`,
        [job.report_id, next, JSON.stringify(e), phase, status, `Repair: ${next}`],
      );
      if (updated.rowCount !== 1) throw Error("lost ownership");
      const changed = phase !== next;
      phase = next;
      if (changed && !["running", "watch", "recovering"].includes(next)) {
        const response = await fetch(alert, {
          method: "POST",
          headers: { "content-type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ report: job.report_id, phase, revision: e.release?.candidate }),
        });
        if (!response.ok) throw Error("alert failed");
      }
    }
    const ctx = { save, enabled, observe, host, image, ask };
    try {
      if (watching) await monitor(e, ctx);
      else if (sha(job.source_sha)) await work(job.fixture?.name, e, ctx);
      else await save("needs-info");
    } catch {
      if (phase === "running" || phase === "queued") await save("needs-info");
      else if (watching && phase === job.phase) await save("halt");
      throw Error("repair stopped");
    }
  } finally {
    await db.end();
  }
}

run(process.argv[2]).catch(() => {
  console.error("Repair host stopped; check control files, job evidence, deployment and alert delivery.");
  process.exitCode = 1;
});
