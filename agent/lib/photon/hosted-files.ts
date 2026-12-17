// Files b hosts itself for a week, for apps that refuse attachments (personal WhatsApp).
// The link is the only key, like a mini page's.
import { randomBytes } from "node:crypto";
import { db as open } from "../db.js";
import { publicBase } from "../public-url.js";

const db = () =>
  open(
    "hosted-files",
    `create table if not exists b_file (
      id text primary key,
      name text not null,
      bytes bytea not null,
      expires_at timestamptz not null
    );
    delete from b_file where expires_at < now();`,
  );

export async function hostFile(bytes: Buffer, name: string, days = 7) {
  const id = randomBytes(12).toString("base64url");
  await (
    await db()
  ).query(`insert into b_file (id, name, bytes, expires_at) values ($1, $2, $3, now() + make_interval(days => $4))`, [
    id,
    name,
    bytes,
    days,
  ]);
  return `${publicBase()}/eve/v1/f/${id}/${encodeURIComponent(name)}`;
}

export async function hostedFile(id: string) {
  const r = await (await db()).query(`select name, bytes from b_file where id = $1 and expires_at > now()`, [id]);
  return (r.rows[0] as { name: string; bytes: Buffer } | undefined) ?? null;
}
