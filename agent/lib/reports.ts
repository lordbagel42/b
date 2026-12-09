// Bug reports and feature requests b files with report_issue, and what became of them. The engineer
// who fixes them sets a status through the reports route, and b hears about it in the conversation
// that filed the report.
import { randomBytes } from "node:crypto";
import { db as open } from "./db.js";

export const STATUSES = ["open", "fixed", "shipped", "wontfix", "needs-info", "duplicate"] as const;
export type Status = (typeof STATUSES)[number];

export interface Report {
  id: string;
  kind: "bug" | "feature";
  title: string;
  sessionId: string;
  auth: unknown;
  status: Status;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const db = () =>
  open(
    "reports",
    `create table if not exists b_report (
      id text primary key,
      kind text not null,
      title text not null,
      details text not null,
      session_id text not null,
      auth jsonb,
      status text not null default 'open',
      note text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );`,
  );

const row = (r: any): Report => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  sessionId: r.session_id,
  auth: r.auth,
  status: r.status,
  note: r.note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function fileReport(r: { kind: string; title: string; details: string; sessionId: string; auth: unknown }) {
  const id = `r_${randomBytes(5).toString("hex")}`;
  await (await db()).query(`insert into b_report (id, kind, title, details, session_id, auth) values ($1, $2, $3, $4, $5, $6)`, [
    id,
    r.kind,
    r.title,
    r.details,
    r.sessionId,
    JSON.stringify(r.auth ?? null),
  ]);
  return id;
}

/** Open reports first, then the most recently updated. */
export async function listReports(limit = 30) {
  const r = await (await db()).query(`select * from b_report order by (status = 'open') desc, updated_at desc limit $1`, [limit]);
  return r.rows.map(row);
}

export async function setStatus(id: string, status: Status, note: string | null) {
  const r = await (await db()).query(`update b_report set status = $2, note = $3, updated_at = now() where id = $1 returning *`, [id, status, note]);
  return r.rows[0] ? row(r.rows[0]) : null;
}
