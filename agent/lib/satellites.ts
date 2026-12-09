// Satellites: dedicated machines b fully controls, reached through a Cloudflare tunnel behind Access.
import { createCipheriv, createDecipheriv, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import pg from "pg";

export const SATELLITE_PORT = 8790;
const DOMAIN = "raygen.dev";
const PAIRING_TTL_MS = 15 * 60_000;

export interface SatelliteInfo {
  name: string;
  labels: string[];
  hostname: string;
  arch: string;
  subnets: string[];
  docker: boolean;
}

export interface Satellite {
  id: string;
  name: string;
  status: "pending" | "pairing" | "paired" | "declined" | "removed";
  code: string;
  info: SatelliteInfo;
  hostname: string | null;
  tunnelId: string | null;
  accessAppId: string | null;
  dnsRecordId: string | null;
  createdAt: Date;
}

let pool: pg.Pool | undefined;
let ready: Promise<void> | undefined;

async function db() {
  pool ??= new pg.Pool({ connectionString: process.env.POSTGRES_URL, max: 3 });
  ready ??= pool
    .query(
      `create table if not exists satellite (
        id text primary key,
        name text not null,
        status text not null,
        code text not null,
        secret text not null,
        info jsonb not null,
        hostname text,
        tunnel_id text,
        access_app_id text,
        dns_record_id text,
        created_at timestamptz not null default now()
      );
      create unique index if not exists satellite_live_name on satellite (name) where status in ('pending', 'pairing', 'paired');
      create table if not exists satellite_binding (
        call_id text primary key,
        satellite_id text not null references satellite (id),
        created_at timestamptz not null default now()
      );
      create table if not exists satellite_activity (
        id bigserial primary key,
        satellite_id text not null,
        call_id text,
        command text not null,
        started_at timestamptz not null default now(),
        finished_at timestamptz,
        exit_code int,
        output_tail text
      );
      create index if not exists satellite_activity_recent on satellite_activity (satellite_id, id desc);`,
    )
    .then(() => undefined);
  await ready;
  return pool;
}

function row(r: any): Satellite {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    code: r.code,
    info: r.info,
    hostname: r.hostname,
    tunnelId: r.tunnel_id,
    accessAppId: r.access_app_id,
    dnsRecordId: r.dns_record_id,
    createdAt: r.created_at,
  };
}

// Satellite bearer secrets are stored encrypted with B_SECRET_KEY (AES-256-GCM).
function key() {
  const hex = process.env.B_SECRET_KEY;
  if (!hex) throw new Error("B_SECRET_KEY is not set");
  return Buffer.from(hex, "hex");
}

function encrypt(text: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

function decrypt(blob: string) {
  const [iv, tag, data] = blob.split(".").map((p) => Buffer.from(p, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key(), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(data!), decipher.final()]).toString("utf8");
}

export function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
}

/** Records a pairing request from a new Satellite. Returns null when too many requests are pending. */
export async function requestPairing(input: { name: string; secret: string; info: SatelliteInfo }) {
  const pool = await db();
  await pool.query(
    `update satellite set status = 'declined' where status = 'pending' and created_at < now() - interval '${PAIRING_TTL_MS / 1000} seconds'`,
  );
  const { rows } = await pool.query(`select count(*)::int as n from satellite where status = 'pending'`);
  if (rows[0].n >= 3) return null;
  const id = `sat_${randomBytes(8).toString("hex")}`;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const r = await pool.query(
    `insert into satellite (id, name, status, code, secret, info) values ($1, $2, 'pending', $3, $4, $5) returning *`,
    [id, slug(input.name), code, encrypt(input.secret), JSON.stringify(input.info)],
  );
  return row(r.rows[0]);
}

export async function getSatellite(idOrName: string) {
  const pool = await db();
  const r = await pool.query(
    `select * from satellite where id = $1 or (name = $1 and status = 'paired') order by created_at desc limit 1`,
    [idOrName],
  );
  return r.rows[0] ? row(r.rows[0]) : null;
}

export async function listSatellites() {
  const pool = await db();
  const r = await pool.query(`select * from satellite where status = 'paired' order by name`);
  return r.rows.map(row);
}

export async function checkSecret(sat: Satellite, given: string) {
  const pool = await db();
  const r = await pool.query(`select secret from satellite where id = $1`, [sat.id]);
  if (!r.rows[0]) return false;
  const [a, b] = [Buffer.from(decrypt(r.rows[0].secret)), Buffer.from(given)];
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function setStatus(id: string, status: Satellite["status"]) {
  const pool = await db();
  await pool.query(`update satellite set status = $2 where id = $1`, [id, status]);
}

/** Creates the Satellite's tunnel, Access app, and DNS record, then marks it paired. */
export async function approvePairing(sat: Satellite) {
  const pool = await db();
  const claimed = await pool.query(`update satellite set status = 'pairing' where id = $1 and status = 'pending'`, [sat.id]);
  if (!claimed.rowCount) throw new Error("that pairing request already closed");
  const hostname = `sat-${sat.name}.${DOMAIN}`;
  const done: Partial<Pick<Satellite, "tunnelId" | "accessAppId" | "dnsRecordId">> = {};
  try {
    const tunnel = await cf(`/accounts/${account()}/cfd_tunnel`, "POST", {
      name: `b-${sat.name}-${sat.id.slice(-6)}`,
      config_src: "cloudflare",
    });
    done.tunnelId = tunnel.id;
    await cf(`/accounts/${account()}/cfd_tunnel/${tunnel.id}/configurations`, "PUT", {
      config: {
        ingress: [{ hostname, service: `http://127.0.0.1:${SATELLITE_PORT}` }, { service: "http_status:404" }],
      },
    });
    // Access goes up before DNS, so the hostname is never reachable without b's service token.
    const app = await cf(`/accounts/${account()}/access/apps`, "POST", {
      name: `b Satellite ${sat.name}`,
      domain: hostname,
      type: "self_hosted",
      session_duration: "24h",
      policies: [{ id: process.env.B_ACCESS_POLICY_ID, precedence: 1 }],
    });
    done.accessAppId = app.id;
    const dns = await cf(`/zones/${process.env.CLOUDFLARE_ZONE_ID}/dns_records`, "POST", {
      type: "CNAME",
      name: hostname,
      content: `${tunnel.id}.cfargotunnel.com`,
      proxied: true,
      comment: `b Satellite ${sat.name}`,
    });
    done.dnsRecordId = dns.id;
  } catch (error) {
    await deprovision(done);
    await setStatus(sat.id, "declined");
    throw error;
  }
  await pool.query(
    `update satellite set status = 'paired', hostname = $2, tunnel_id = $3, access_app_id = $4, dns_record_id = $5 where id = $1`,
    [sat.id, hostname, done.tunnelId, done.accessAppId, done.dnsRecordId],
  );
  return { ...sat, status: "paired" as const, hostname, ...done };
}

/** Deletes a Satellite's Cloudflare resources and marks it removed. */
export async function removeSatellite(sat: Satellite) {
  await deprovision(sat);
  await setStatus(sat.id, "removed");
}

async function deprovision(r: Partial<Pick<Satellite, "tunnelId" | "accessAppId" | "dnsRecordId">>) {
  const steps = [
    r.dnsRecordId && (() => cf(`/zones/${process.env.CLOUDFLARE_ZONE_ID}/dns_records/${r.dnsRecordId}`, "DELETE")),
    r.accessAppId && (() => cf(`/accounts/${account()}/access/apps/${r.accessAppId}`, "DELETE")),
    r.tunnelId &&
      (async () => {
        await cf(`/accounts/${account()}/cfd_tunnel/${r.tunnelId}/connections`, "DELETE").catch(() => {});
        await cf(`/accounts/${account()}/cfd_tunnel/${r.tunnelId}`, "DELETE");
      }),
  ];
  for (const step of steps) if (step) await step().catch((e) => console.warn("satellite cleanup failed", e));
}

export async function tunnelToken(sat: Satellite): Promise<string> {
  return cf(`/accounts/${account()}/cfd_tunnel/${sat.tunnelId}/token`, "GET");
}

function account() {
  return process.env.CLOUDFLARE_ACCOUNT_ID!;
}

async function cf(path: string, method: string, body?: unknown) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { success: boolean; result: any; errors: unknown };
  if (!json.success) throw new Error(`Cloudflare ${method} ${path} failed: ${JSON.stringify(json.errors)}`);
  return json.result;
}

/** Binds a workflow tool call to the Satellite its helper should run on. */
export async function bindCall(callId: string, satelliteId: string) {
  const pool = await db();
  await pool.query(`insert into satellite_binding (call_id, satellite_id) values ($1, $2) on conflict do nothing`, [
    callId,
    satelliteId,
  ]);
}

export async function boundSatellite(callId: string) {
  const pool = await db();
  const r = await pool.query(
    `select s.* from satellite_binding b join satellite s on s.id = b.satellite_id where b.call_id = $1`,
    [callId],
  );
  return r.rows[0] ? row(r.rows[0]) : null;
}

/** Calls a Satellite's API with b's Access service token and the Satellite's bearer secret. */
export async function callSatellite(sat: Satellite, path: string, init: { body?: unknown; signal?: AbortSignal } = {}) {
  const pool = await db();
  const r = await pool.query(`select secret from satellite where id = $1`, [sat.id]);
  if (!sat.hostname || !r.rows[0]) throw new Error(`Satellite ${sat.name} is not paired`);
  return fetch(`https://${sat.hostname}${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${decrypt(r.rows[0].secret)}`,
      "cf-access-client-id": process.env.B_ACCESS_CLIENT_ID!,
      "cf-access-client-secret": process.env.B_ACCESS_CLIENT_SECRET!,
      "content-type": "application/json",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
    redirect: "manual",
  });
}

/** Returns the Satellite's live info, or null when it doesn't answer within five seconds. */
export async function pingSatellite(sat: Satellite) {
  try {
    const res = await callSatellite(sat, "/v1/info", { signal: AbortSignal.timeout(5000) });
    return res.ok ? ((await res.json()) as SatelliteInfo) : null;
  } catch {
    return null;
  }
}

/** Records a helper command as it starts. Best-effort: logging never blocks or fails the command. */
export async function logCommandStart(satelliteId: string, callId: string | undefined, command: string) {
  try {
    const pool = await db();
    const r = await pool.query(
      `insert into satellite_activity (satellite_id, call_id, command) values ($1, $2, $3) returning id`,
      [satelliteId, callId ?? null, command.slice(0, 2000)],
    );
    return String(r.rows[0].id);
  } catch {
    return null;
  }
}

export async function logCommandEnd(id: string | null, exitCode: number, outputTail: string) {
  if (!id) return;
  try {
    const pool = await db();
    await pool.query(`update satellite_activity set finished_at = now(), exit_code = $2, output_tail = $3 where id = $1`, [
      id,
      exitCode,
      outputTail.slice(-1000),
    ]);
  } catch {}
}

/** The newest helper commands on a Satellite, newest first. */
export async function recentActivity(satelliteId: string, limit: number) {
  const pool = await db();
  const r = await pool.query(
    `select call_id, command, started_at, finished_at, exit_code, output_tail
       from satellite_activity where satellite_id = $1 order by id desc limit $2`,
    [satelliteId, limit],
  );
  return r.rows as {
    call_id: string | null;
    command: string;
    started_at: Date;
    finished_at: Date | null;
    exit_code: number | null;
    output_tail: string | null;
  }[];
}
