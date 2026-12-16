// Credentials b uses on its owner's behalf: API tokens and passwords the owner types into a page
// from b, never into chat. Values are encrypted at rest with B_CREDENTIALS_KEY, which only the
// server has, and never reach the model: tools refer to a credential by name, fill it in at the
// last moment, and strip it from whatever comes back.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { db as open } from "../db.js";

/** Names double as environment variable names on a Satellite, such as GITHUB_TOKEN; it keeps its own PATH, HOME, and USER. */
export const validName = (name: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(name) && !["PATH", "HOME", "USER"].includes(name);

export interface Credential {
  name: string;
  description: string;
  /** Hosts the owner agreed to send it to, such as api.github.com or *.example.com. */
  hosts: string[];
  /** The owner said uses of this one need no approval (still only to its hosts). */
  noApproval: boolean;
  /** ISO strings, so tool output stays JSON. */
  updatedAt: string;
  lastUsedAt: string | null;
}

const db = () =>
  open(
    "credentials",
    `create table if not exists b_credential (
      name text primary key,
      description text not null,
      hosts text[] not null,
      secret bytea not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_used_at timestamptz
    );
    alter table b_credential add column if not exists no_approval boolean not null default false;`,
  );

function key() {
  const raw = process.env.B_CREDENTIALS_KEY;
  const bytes = raw ? Buffer.from(raw, "base64") : null;
  if (bytes?.length !== 32) throw new Error("B_CREDENTIALS_KEY isn't set to 32 base64 bytes, so b can't store or read credentials.");
  return bytes;
}

// AES-256-GCM with the name as associated data, so a row's secret can't be moved under another name.
export function seal(name: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv).setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function unseal(name: string, sealed: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", key(), sealed.subarray(0, 12)).setAAD(Buffer.from(name));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
}

const row = (r: any): Credential => ({
  name: r.name,
  description: r.description,
  hosts: r.hosts,
  noApproval: r.no_approval === true,
  updatedAt: new Date(r.updated_at).toISOString(),
  lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
});

export async function saveCredential(c: { name: string; description: string; hosts: string[]; value: string }) {
  await (await db()).query(
    `insert into b_credential (name, description, hosts, secret) values ($1, $2, $3, $4)
     on conflict (name) do update set description = $2, hosts = $3, secret = $4, updated_at = now()`,
    [c.name, c.description, c.hosts, seal(c.name, c.value)],
  );
}

export async function listCredentials() {
  const r = await (await db()).query(`select name, description, hosts, no_approval, updated_at, last_used_at from b_credential order by name`);
  return r.rows.map(row);
}

export async function setNoApproval(name: string, on: boolean) {
  const r = await (await db()).query(`update b_credential set no_approval = $2 where name = $1`, [name, on]);
  return (r.rowCount ?? 0) > 0;
}

/** True when every named credential exists and is marked approval-free. */
export async function allApprovalFree(names: string[]) {
  const unique = [...new Set(names)];
  if (!unique.length) return false;
  const r = await (await db()).query(`select count(*)::int n from b_credential where name = any($1) and no_approval`, [unique]);
  return r.rows[0].n === unique.length;
}

export async function deleteCredential(name: string) {
  const r = await (await db()).query(`delete from b_credential where name = $1`, [name]);
  return (r.rowCount ?? 0) > 0;
}

/** Decrypts the named credentials and marks them used. Throws naming any that don't exist. */
export async function loadCredentials(names: string[]) {
  const unique = [...new Set(names)];
  if (!unique.length) return new Map<string, Credential & { value: string }>();
  const r = await (await db()).query(
    `update b_credential set last_used_at = now() where name = any($1) returning *`,
    [unique],
  );
  const found = new Map(r.rows.map((x: any) => [x.name as string, { ...row(x), value: unseal(x.name, x.secret) }]));
  const missing = unique.filter((n) => !found.has(n));
  if (missing.length) throw new Error(`No saved credential named ${missing.join(", ")}. Ask your owner for it with the credentials tool.`);
  return found;
}

/** Normalizes a host the owner will approve: a hostname, IP, or *.domain.tld, without scheme or port. */
export function normalizeHost(host: string) {
  const h = host.trim().toLowerCase();
  // A wildcard needs a real domain under it, so it can't be *.com.
  return /^\*\.[a-z0-9-]+(\.[a-z0-9-]+)+$|^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h) ? h : null;
}

/** LAN addresses a Satellite may reach with a credential: private IPs and local-only names. */
export function isLocalHost(hostname: string) {
  const h = hostname.toLowerCase();
  const ip = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
  }
  return !h.includes(".") || /\.(local|lan|home\.arpa|internal)$/.test(h);
}

export function hostAllowed(hostname: string, hosts: string[]) {
  const h = hostname.toLowerCase();
  return hosts.some((allowed) => (allowed.startsWith("*.") ? h.endsWith(allowed.slice(1)) : h === allowed));
}

// {{credential:NAME}} inserts the value; {{credential:NAME:base64}} inserts it base64-encoded,
// for HTTP Basic auth with a stored user:password.
const PLACEHOLDER = /\{\{credential:([A-Z][A-Z0-9_]*)(:base64)?\}\}/g;

export function placeholderNames(...texts: string[]) {
  return [...new Set(texts.flatMap((t) => [...t.matchAll(PLACEHOLDER)].map((m) => m[1]!)))];
}

/** Fills placeholders; `encode` escapes each value for where it goes, such as a URL. */
export function fill(text: string, values: Map<string, { value: string }>, encode = (v: string) => v) {
  return text.replace(PLACEHOLDER, (_, name: string, b64?: string) => {
    const value = values.get(name)!.value;
    return encode(b64 ? Buffer.from(value).toString("base64") : value);
  });
}

/** Replaces every form of a credential that could come back in output: raw, base64, URL- or JSON-escaped. */
export function redactor(values: Iterable<{ name: string; value: string }>) {
  const forms: [string, string][] = [];
  for (const { name, value } of values) {
    if (value.length < 4) continue;
    for (const form of new Set([value, Buffer.from(value).toString("base64"), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      forms.push([form, `[credential ${name}]`]);
    }
  }
  forms.sort((a, b) => b[0].length - a[0].length);
  return (text: string) => {
    let out = forms.reduce((t, [form, label]) => t.split(form).join(label), text);
    // Output cut mid-value would end in the value's first characters, so drop such a tail too.
    for (const [form, label] of forms) {
      for (let n = Math.min(form.length - 1, out.length); n >= 4; n--) {
        if (out.endsWith(form.slice(0, n))) {
          out = out.slice(0, -n) + label;
          break;
        }
      }
    }
    return out;
  };
}

/** A redactor for every stored credential, for output from a machine that may hold any of them. */
export async function redactAll() {
  try {
    const r = await (await db()).query(`select name, secret from b_credential`);
    return redactor(r.rows.map((x: any) => ({ name: x.name, value: unseal(x.name, x.secret) })));
  } catch {
    // Without the key nothing can have been handed out, so there's nothing to blank out.
    return (text: string) => text;
  }
}

/**
 * A connection's bearer token: the environment variable if the deployment sets one, else the stored
 * credential of the same name, but only when its approved hosts cover the connection's URL. The value
 * goes into the connection's request headers and never reaches the model.
 */
export async function connectionToken(name: string, url: string) {
  const fromEnv = process.env[name];
  if (fromEnv) return { token: fromEnv };
  const stored = await loadCredentials([name]).catch(() => null);
  const credential = stored?.get(name);
  if (!credential) throw new Error(`${name} isn't set. Save it with the credentials tool (request, or import a key you hold).`);
  const host = new URL(url).hostname;
  if (!hostAllowed(host, credential.hosts)) throw new Error(`${name} isn't approved for ${host}; it may only go to ${credential.hosts.join(", ")}.`);
  return { token: credential.value };
}
