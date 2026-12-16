// Bug reports and feature requests b files with report_issue (and the owner's :bug: reaction), and
// what became of them. A report is a record: the self-improvement extension
// (agent/extensions/self-improvement.ts) reads the open ones as host signals on its next cycle and
// writes each experiment's outcome back here, so my_reports shows the draft PR, the merge or the reason
// it passed.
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
      add column if not exists source_key text unique, add column if not exists delivery text;
    create table if not exists b_self_improvement_report (id text primary key, url text, created_at timestamptz not null default now());`,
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

/** Files a report as a record. The one path report_issue and the owner's :bug: reactions share. */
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
  // `where` is how the report was filed (a channel and thread, or a reaction); keep it with the details.
  const details = r.where ? `${r.details}\n\nWhere: ${JSON.stringify(r.where)}` : r.details;
  // A retry with the same idempotency key keeps the original row and id.
  const result = await (
    await db()
  ).query(
    `insert into b_report (id, kind, title, details, session_id, auth, source_key, delivery, status)
     values ($1,$2,$3,$4,$5,$6,$7,'self-improvement','open')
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
  return { id: result.rows[0].id };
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

// --- The self-improvement extension's view of reports -------------------------------------------
// Types are structural copies of @eve/self-improvement/core's Finding and Report, so this module and
// its tests load without the extension.

/**
 * The extension ranks host and telemetry findings together and considers only the top three
 * (analyze.mjs, rankFindings). Two reports leave one place for its own telemetry findings.
 */
const SIGNAL_LIMIT = 2;
const SIGNAL_PREFIX = "report:";

export interface Signal {
  id: string;
  target: string;
  metric: "correction" | "failure" | "latency" | "redundancy";
  count: number;
  samples: number;
  principals: number;
  summary: string;
}

/**
 * The oldest reports still waiting on a fix, as host findings. Each cycle settles one (a draft PR, or
 * closed with a reason), so the queue drains oldest first and none starves. Both kinds rank as
 * `correction`, the extension's highest priority, because a person wrote each one down. `needs-info`
 * reports are included: the analyst can settle them with the code and telemetry it has.
 */
export async function reportSignals(): Promise<Signal[]> {
  const { rows } = await (
    await db()
  ).query(`select id, kind, title, details from b_report where status in ('open','needs-info') order by created_at limit $1`, [
    SIGNAL_LIMIT,
  ]);
  return rows.map((r: { id: string; kind: string; title: string; details: string }) => ({
    id: `${SIGNAL_PREFIX}${r.id}`,
    target: `report_issue:${r.kind === "feature" ? "feature" : "bug"}`,
    metric: "correction" as const,
    count: 1,
    samples: 1,
    principals: 1,
    summary: `${r.title}\n\n${r.details}`.slice(0, 1000),
  }));
}

export interface CycleReport {
  id: string;
  date: string;
  status: string;
  checks: { name: string; status: string; reason: string; url?: string }[];
  findings: { id: string; summary: string }[];
  experiment?: {
    id: string;
    status: string;
    reason?: string;
    hypothesis?: { findingId: string; hypothesis: string };
    candidate?: { pr: number; url: string };
  };
}

/** What a report's experiment means for the report's own status, or null when it hasn't settled. */
export function reportOutcome(report: CycleReport): { id: string; status: Status; note: string } | null {
  const experiment = report.experiment;
  // With an experiment, the report's findings are that experiment's finding (controller.mjs, reportFor).
  // A no-action rejection has no hypothesis, so the finding is the only place its id lives.
  const findingId = experiment ? (report.findings[0]?.id ?? experiment.hypothesis?.findingId) : undefined;
  if (!experiment || !findingId?.startsWith(SIGNAL_PREFIX)) return null;
  const id = findingId.slice(SIGNAL_PREFIX.length);
  const pr = experiment.candidate?.url;
  switch (experiment.status) {
    case "merged":
    case "shipped":
      return { id, status: "shipped", note: `Merged ${pr ?? "the self-improvement PR"}.` };
    case "rejected":
      return { id, status: "wontfix", note: experiment.reason ?? "Self-improvement closed it without a change." };
    case "review":
    case "ready":
    case "merging":
    case "deploying":
    case "monitoring":
      return pr ? { id, status: "fixed", note: `Draft PR ${pr} is waiting for review.` } : null;
    default:
      return null;
  }
}

/** The owner's Slack DM copy of one cycle: outcome first, then the PR or reason, then what it looked at. */
export function cycleMessage(report: CycleReport): string {
  const experiment = report.experiment;
  const lines = [`**Self-improvement** · ${experiment?.status ?? report.status} · ${report.date}`];
  if (experiment?.candidate) lines.push(`PR: ${experiment.candidate.url}`);
  if (experiment?.hypothesis) lines.push(experiment.hypothesis.hypothesis.trim());
  if (experiment?.reason) lines.push(`> ${experiment.reason.trim()}`);
  const outcome = reportOutcome(report);
  if (outcome) lines.push(`Report \`${outcome.id}\` is now ${outcome.status}.`);
  const failing = report.checks.filter((c) => c.status === "failed" || c.status === "unavailable");
  if (failing.length) lines.push("", ...failing.slice(0, 5).map((c) => `- ${c.name}: ${c.status}, ${c.reason}`));
  if (!experiment && report.findings.length) {
    lines.push("", `${report.findings.length} finding(s), none taken this run.`);
  }
  return lines.join("\n");
}

/**
 * Records the report status a cycle settles, then delivers the cycle report to the owner's Slack DM
 * once per report id. The extension doesn't retry a failed delivery; it marks the cycle's delivery
 * check unavailable. A settled report (shipped, wontfix, duplicate) never moves back.
 */
export async function deliverCycleReport(report: CycleReport): Promise<{ status: "sent" | "already-sent"; id: string; url: string }> {
  const database = await db();
  const outcome = reportOutcome(report);
  if (outcome) {
    await database.query(
      `update b_report set status = $2, note = $3, updated_at = now() where id = $1 and status not in ('shipped','wontfix','duplicate')`,
      [outcome.id, outcome.status, outcome.note],
    );
  }
  const { rows } = await database.query(`select url from b_self_improvement_report where id = $1`, [report.id]);
  if (rows[0]?.url) return { status: "already-sent", id: report.id, url: rows[0].url };

  const { post, resolve } = await import("./outbound.js");
  const destination = await resolve(
    { authenticator: "slack", principalId: process.env.B_OWNER_SLACK_ID, attributes: { role: "owner" } },
    "slack",
    "",
  );
  if ("error" in destination) throw new Error(`No owner DM for the self-improvement report: ${destination.error}`);
  const { messageId } = await post("slack", destination.threadId, cycleMessage(report), [], "", "a self-improvement report");
  const channel = destination.threadId.split(":")[1];
  const url = `https://slack.com/archives/${channel}/p${String(messageId).replace(".", "")}`;
  await database.query(
    `insert into b_self_improvement_report (id, url) values ($1, $2) on conflict (id) do update set url = excluded.url`,
    [report.id, url],
  );
  return { status: "sent", id: report.id, url };
}
