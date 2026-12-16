// What a feedback report is, what makes one acceptable, and how it reads when pasted to Vercel.
import { DatabaseSync } from "node:sqlite";

// The leaderboard's product tags (https://feedback-leaderboard.vercel.dev).
export const PRODUCTS = ["fx", "eve", "ai-sdk", "ai-gateway", "token-pass", "vercel"] as const;
export const KINDS = ["bug", "docs", "rough-edge", "idea"] as const;
// draft: an agent filed it. ready: raygen approved it. submitted: posted to Vercel.
// verified (+1 point) and fixed (+2 more) mirror the leaderboard; rejected and duplicate score nothing.
export const STATUSES = ["draft", "ready", "submitted", "verified", "fixed", "rejected", "duplicate"] as const;

// Who to tag in #mitochondria-is-the-powerhouse-of-the-vercell, per the Token Pass announcement.
export const CONTACT: Record<string, string> = {
  fx: "@Esteban (esteban.suarez)",
  eve: "@colton (colton.padden)",
  "ai-sdk": "@harpreet",
  "ai-gateway": "@harpreet",
  "token-pass": "@harpreet",
  vercel: "@harpreet",
};

export type Report = {
  id: number;
  created_at: string;
  updated_at: string;
  source: string;
  source_ref: string;
  product: string;
  kind: string;
  title: string;
  summary: string;
  steps: string;
  expected: string;
  actual: string;
  environment: string;
  evidence: string;
  status: string;
  review_note: string;
  vercel_url: string;
};

export const EDITABLE = ["product", "kind", "title", "summary", "steps", "expected", "actual", "environment", "evidence"] as const;

export function openDb(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`create table if not exists reports (
    id integer primary key,
    created_at text not null default (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    source text not null, source_ref text not null default '',
    product text not null, kind text not null, title text not null, summary text not null,
    steps text not null default '', expected text not null, actual text not null, environment text not null,
    evidence text not null default '', status text not null default 'draft',
    review_note text not null default '', vercel_url text not null default '')`);
  return db;
}

// Credentials that must never reach Vercel, or this database.
const SECRET = [
  /\bvck_[A-Za-z0-9]{10,}/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abpre]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
];

const LIMITS: Record<string, [number, number]> = {
  title: [8, 120],
  summary: [20, 2000],
  steps: [0, 4000],
  expected: [5, 1500],
  actual: [5, 3000],
  environment: [5, 1000],
  evidence: [0, 6000],
};

/** Checks a full set of report fields; returns the cleaned fields or what to fix. */
export function validate(input: Record<string, unknown>): { ok: true; fields: Record<string, string> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const fields: Record<string, string> = {};
  for (const name of EDITABLE) {
    const value = input[name] ?? "";
    if (typeof value !== "string") errors.push(`${name} must be a string`);
    fields[name] = typeof value === "string" ? value.replace(/\r\n/g, "\n").trim() : "";
  }
  if (!PRODUCTS.includes(fields.product as never)) errors.push(`product must be one of ${PRODUCTS.join(", ")}`);
  if (!KINDS.includes(fields.kind as never)) errors.push(`kind must be one of ${KINDS.join(", ")}`);
  for (const [name, [min, max]] of Object.entries(LIMITS)) {
    const length = fields[name]!.length;
    if (length > max) errors.push(`${name} is longer than ${max} characters`);
    else if (min && length < min) errors.push(`${name} needs at least ${min} characters`);
  }
  // A bug or rough edge nobody can reproduce does not score, so it needs at least two concrete steps.
  if ((fields.kind === "bug" || fields.kind === "rough-edge") && stepList(fields.steps!).length < 2)
    errors.push("steps needs at least two reproduction steps, one per line, for a bug or rough edge");
  for (const [name, value] of Object.entries(fields))
    if (SECRET.some((pattern) => pattern.test(value))) errors.push(`${name} looks like it contains a credential; remove it`);
  return errors.length ? { ok: false, errors } : { ok: true, fields };
}

// Bugs in this inbox, b's vercel_feedback tool, or the filing-vercel-feedback skill. Each one starts an Amp thread that fixes it.
export const BUG_FIELDS = ["title", "summary", "steps", "expected", "actual", "evidence"] as const;
export const BUG_STATUSES = ["open", "fixing", "fixed", "wontfix"] as const;

export type Bug = {
  id: number;
  created_at: string;
  source: string;
  title: string;
  summary: string;
  steps: string;
  expected: string;
  actual: string;
  evidence: string;
  status: string;
  thread_url: string;
  forwarded_at: string;
  forward_error: string;
};

export function openBugs(db: DatabaseSync) {
  db.exec(`create table if not exists bugs (
    id integer primary key,
    created_at text not null default (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    source text not null, title text not null, summary text not null, steps text not null,
    expected text not null, actual text not null, evidence text not null default '',
    status text not null default 'open', thread_url text not null default '',
    forwarded_at text not null default '', forward_error text not null default '')`);
}

export function validateBug(
  input: Record<string, unknown>,
): { ok: true; fields: Record<string, string> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const fields: Record<string, string> = {};
  for (const name of BUG_FIELDS) {
    const value = input[name] ?? "";
    if (typeof value !== "string") errors.push(`${name} must be a string`);
    fields[name] = typeof value === "string" ? value.replace(/\r\n/g, "\n").trim() : "";
    const [min, max] = LIMITS[name]!;
    if (fields[name]!.length > max) errors.push(`${name} is longer than ${max} characters`);
    else if (min && fields[name]!.length < min) errors.push(`${name} needs at least ${min} characters`);
  }
  if (stepList(fields.steps!).length < 1) errors.push("steps needs at least one step that shows the bug");
  for (const [name, value] of Object.entries(fields))
    if (SECRET.some((pattern) => pattern.test(value))) errors.push(`${name} looks like it contains a credential; remove it`);
  return errors.length ? { ok: false, errors } : { ok: true, fields };
}

export function stepList(steps: string): string[] {
  return steps
    .split("\n")
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, "").trim())
    .filter(Boolean);
}

const STOP = new Set("the and for with when from that this does not into then than have has are was its can cant doesnt dont".split(" "));
/** The words `similar` matches on: three or more characters, minus stopwords. */
export const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9.+-]{2,}/g)
      ?.filter((w) => !STOP.has(w)) ?? [],
  );

/**
 * Reports whose title and summary are most like `query`, best first, scored from 0 to 1 (cosine similarity). Each word
 * counts by how rare it is among `reports`, so words most of them use, such as a product's name, count for almost nothing.
 */
export function similar(reports: Report[], query: string, limit = 5): Array<{ report: Report; score: number }> {
  const wanted = words(query);
  const docs = reports.map((report) => words(`${report.title} ${report.summary}`));
  const weight = (w: string) => Math.log((reports.length + 1) / Math.max(1, docs.filter((have) => have.has(w)).length)) ** 2;
  const norm = (set: Set<string>) => Math.sqrt([...set].reduce((sum, w) => sum + weight(w), 0));
  const wantedNorm = norm(wanted);
  return reports
    .map((report, i) => {
      const have = docs[i]!;
      const shared = [...wanted].filter((w) => have.has(w)).reduce((sum, w) => sum + weight(w), 0);
      const score = shared && shared / (wantedNorm * norm(have));
      return { report, score: Math.round(score * 100) / 100 };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || b.report.id - a.report.id)
    .slice(0, limit);
}

/** The report as plain text, ready for the leaderboard's submit form or a Slack thread. */
export function copyText(report: Report): string {
  const steps = stepList(report.steps);
  const ideaLabels = report.kind === "idea";
  return [
    `${report.title} (${report.product}, ${report.kind})`,
    "",
    report.summary,
    ...(steps.length ? ["", "Steps to reproduce:", ...steps.map((step, i) => `${i + 1}. ${step}`)] : []),
    "",
    `${ideaLabels ? "What I'd want" : "Expected"}: ${report.expected}`,
    `${ideaLabels ? "What happens today" : "Actual"}: ${report.actual}`,
    `Environment: ${report.environment}`,
    ...(report.evidence ? ["", "Evidence:", report.evidence] : []),
  ].join("\n");
}

export function score(reports: Report[]) {
  const count = (status: string) => reports.filter((r) => r.status === status).length;
  return {
    drafts: count("draft"),
    ready: count("ready"),
    waiting: count("submitted"),
    points: count("verified") + 3 * count("fixed"),
  };
}
