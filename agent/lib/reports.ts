// Bug reports and feature requests b files with report_issue, and what became of them. The engineer
// who fixes them sets a status through the reports route, and b hears about it in the conversation
// that filed the report.
import { createHash, randomBytes } from "node:crypto";
import { db as open } from "./db.js";
import { isOwner } from "./owner.js";

export const STATUSES = ["open", "fixed", "shipped", "wontfix", "needs-info", "duplicate"] as const;
export type Status = (typeof STATUSES)[number];

export interface Report {
  id: string;
  kind: "bug" | "feature";
  title: string;
  /** The conversation that filed it, or null when it came from outside one (a Slack reaction). */
  sessionId: string | null;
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
    );
    alter table b_report alter column session_id drop not null,
      add column if not exists source_key text unique, add column if not exists delivery text;
    create table if not exists b_repair (
      report_id text primary key references b_report(id), source_sha text, fixture jsonb,
      phase text not null, evidence jsonb not null default '{}', updated_at timestamptz not null default now()
    );
    alter table b_repair add column if not exists lease_until timestamptz, add column if not exists lease text,
      add column if not exists card jsonb, add column if not exists notified boolean not null default false;`,
  );

/** The reports table's connection, for code that lives outside this module (report-title-backfill). */
export const reportsDb = () => db();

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

/**
 * Where filed reports go while `B_REPORTS_LOCAL_UNTIL` is in the future: back to b itself instead of
 * the engineer's webhook. The owner hit their Claude limits (2026-12-12), so reports stay in-house
 * until the switch expires; set or unset the env var and it turns on or off with no deploy.
 */
export function reportsGoToB(now = Date.now()): boolean {
  const raw = process.env.B_REPORTS_LOCAL_UNTIL;
  if (!raw) return false;
  const until = Date.parse(raw);
  // A value nobody can parse is a mistake, and the safe reading of a mistake is "off".
  if (!Number.isFinite(until)) return false;
  return now < until;
}

/** Exactly one destination per source event. Only factory jobs can enter the release lane. */
export type ReportDelivery = "b" | "amp" | "factory" | "triage";

export interface SubmittedReport {
  id: string;
  delivered: ReportDelivery;
}

/**
 * Files a report and sends it where reports go right now: the engineer who fixes them, or back to b
 * when `reportsGoToB()` says so. The one path report_issue and the owner's Slack :bug: reaction share.
 */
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
}): Promise<SubmittedReport> {
  const principal = r.auth as { authenticator?: string; principalId?: string; attributes?: { role?: string; via?: unknown } } | null;
  const direct =
    principal?.attributes?.role === "owner" && !("via" in principal.attributes) && principal.authenticator !== "sms" && isOwner(principal);
  // The factory is opt-in: by default reports go to the owner's Amp thread (B_ISSUE_WEBHOOK_URL).
  const factory = process.env.B_REPAIR_INTAKE === "on";
  const eligible = direct || (principal?.authenticator === "app" && principal.principalId === "eve:app" && r.kind === "bug");
  const route = factory ? (eligible ? "factory" : "triage") : reportsGoToB() ? "b" : "amp";
  const url = process.env.B_ISSUE_WEBHOOK_URL;
  // Nobody to send it to and nowhere to hand it over: don't file a row no one will ever see.
  if (route === "amp" && !url) throw new Error("Issue reporting isn't configured (B_ISSUE_WEBHOOK_URL is missing).");
  const phase = r.reactionFromOwner === false ? "clarify" : "queued";
  const proposed = `r_${randomBytes(5).toString("hex")}`;
  // A retry across a routing switch keeps the original id and destination. A report and
  // its sanitized job are written by one statement, even if this process dies afterwards.
  const result = await (
    await db()
  ).query(
    `with filed as (
    insert into b_report (id, kind, title, details, session_id, auth, source_key, delivery, status)
    values ($1,$2,$3,$4,$5,$6,$7,$8,'open')
    on conflict (source_key) do update set source_key=excluded.source_key returning id,delivery
  ), job as (
    insert into b_repair(report_id,phase,evidence)
    select id,$9,jsonb_build_object('directOwner',$10::boolean) from filed where delivery='factory' and id=$1 on conflict do nothing
  ) select * from filed`,
    [
      proposed,
      r.kind,
      r.title,
      r.details,
      r.sessionId ?? null,
      JSON.stringify(r.auth ?? null),
      createHash("sha256").update(r.idempotencyKey).digest("hex"),
      route,
      phase,
      direct && r.reactionFromOwner === undefined,
    ],
  );
  const { id, delivery } = result.rows[0];
  if (delivery === "factory" || delivery === "triage") return { id, delivered: delivery };

  // Local mode: the webhook is not touched even when it is configured, and b hears the report here
  // instead of waiting for a status update.
  if (delivery === "b") {
    console.log(`report_local ${JSON.stringify({ id, kind: r.kind })}`);
    return { id, delivered: "b" };
  }

  if (delivery !== "amp" || !url) throw new Error("Original report destination unavailable");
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
  return { id, delivered: "amp" };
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
  ).query(
    `update b_report set status = $2, note = $3, updated_at = now() where id = $1 and delivery is distinct from 'factory' returning *`,
    [id, status, note],
  );
  return r.rows[0] ? row(r.rows[0]) : null;
}
