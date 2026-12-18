// Bug reports and feature requests b files with report_issue (and the owner's :bug: reaction), and
// what became of them. Each one is posted to the owner's Amp thread (B_ISSUE_WEBHOOK_URL), which fixes
// it and sets its status through the reports route (channels/reports.ts); b hears each change in the
// conversation that filed it.
import { createHash, randomBytes } from "node:crypto";
import { db as open } from "./db.js";

export const STATUSES = ["open", "fixed", "shipped", "wontfix", "needs-info", "duplicate"] as const;
export type Status = (typeof STATUSES)[number];

export interface Report {
  id: string;
  kind: "bug" | "feature";
  title: string;
  details: string;
  /** The conversation that filed it, or null when it came from outside one (a Slack reaction). */
  sessionId: string | null;
  auth: unknown;
  status: Status;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// b_repair, the retired repair factory's job table, stays in the database untouched: nothing reads it.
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
    );
    alter table b_report alter column session_id drop not null,
      add column if not exists source_key text unique, add column if not exists delivery text;`,
  );

/** The reports table's connection, for code that lives outside this module (commitments, Mission Control). */
export const reportsDb = () => db();

const row = (r: any): Report => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  details: r.details,
  sessionId: r.session_id,
  auth: r.auth,
  status: r.status,
  note: r.note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Files a report and sends it to the Amp thread. The one path report_issue and the owner's :bug: reactions share. */
export async function submitReport(r: {
  kind: string;
  title: string;
  details: string;
  auth: unknown;
  sessionId?: string | null;
  idempotencyKey: string;
  where?: unknown;
  signal?: AbortSignal;
  reactionFromOwner?: boolean;
}): Promise<{ id: string }> {
  const url = process.env.B_ISSUE_WEBHOOK_URL;
  // Nowhere to send it: don't file a row no one will ever see.
  if (!url) throw new Error("Issue reporting isn't configured (B_ISSUE_WEBHOOK_URL is missing).");
  // `where` is how the report was filed (a channel and thread, or a reaction); keep it with the details.
  const details = r.where ? `${r.details}\n\nWhere: ${JSON.stringify(r.where)}` : r.details;
  // A retry with the same idempotency key keeps the original row and id, and the webhook dedupes on it.
  const result = await (
    await db()
  ).query(
    `insert into b_report (id, kind, title, details, session_id, auth, source_key, delivery, status)
     values ($1,$2,$3,$4,$5,$6,$7,'amp','open')
     on conflict (source_key) do update set source_key=excluded.source_key returning id`,
    [
      `r_${randomBytes(5).toString("hex")}`,
      r.kind,
      r.title,
      details,
      r.sessionId ?? null,
      JSON.stringify(r.auth ?? null),
      createHash("sha256").update(r.idempotencyKey).digest("hex"),
    ],
  );
  const id: string = result.rows[0].id;
  const principal = r.auth as { authenticator?: string; principalId?: string; attributes?: { role?: string } } | null;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": r.idempotencyKey },
    signal: r.signal,
    body: JSON.stringify({
      id,
      kind: r.kind,
      title: r.title,
      details: r.details,
      sessionId: r.sessionId ?? null,
      reporter: principal ? `${principal.authenticator}:${principal.principalId} (${principal.attributes?.role ?? "unknown"})` : "unknown",
      where: r.where ?? null,
    }),
  });
  if (!response.ok) throw new Error(`Report failed: HTTP ${response.status}`);
  return { id };
}

/** Open reports first, then the most recently updated. */
export async function listReports(limit = 30, id?: string) {
  const r = await (
    await db()
  ).query(`select * from b_report where $2::text is null or id=$2 order by (status = 'open') desc, updated_at desc limit $1`, [
    limit,
    id ?? null,
  ]);
  return r.rows.map(row);
}

export async function setStatus(id: string, status: Status, note: string | null) {
  const r = await (
    await db()
  ).query(`update b_report set status = $2, note = $3, updated_at = now() where id = $1 returning *`, [id, status, note]);
  return r.rows[0] ? row(r.rows[0]) : null;
}
