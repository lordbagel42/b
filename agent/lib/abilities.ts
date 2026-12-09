// Abilities: things b learned to do once, then grew onto itself so next time costs no model call.
//
// An ability is a procedure, not a memory. A memory helps b understand someone next time; an ability
// is a saved sequence of steps that is *tested* before it counts, then replayed by plain code forever.
//
// Where they live:
//   - the procedures themselves: `abilities/<slug>.md` in b's memory repo (git history is the audit log)
//   - how often each ran and whether it worked: one Postgres table here
//
// The deliberate cost of getting it wrong: an ability is only usable once it has passed a check. A
// step that was written from a guess and never verified is worse than no ability at all, because it
// replays confidently.
import { db as open } from "./db.js";

export interface AbilityStep {
  /** What this step does, in the imperative. */
  do: string;
  /** How to tell it worked. Required on at least the final step. */
  check?: string;
}

export interface Ability {
  slug: string;
  name: string;
  /** One line: when to reach for this instead of thinking it through again. */
  when: string;
  steps: AbilityStep[];
  /** Commands or tools the steps assume. Written down so a replay fails loudly when one disappears. */
  requires: string[];
  /** The command or tool call that proved it works, and what it printed. */
  check: string;
  /** How many times a verified replay has actually worked. Starts at 0. */
  confirmed: number;
  created: string;
  updated: string;
}

const TABLE = `create table if not exists ability_run (
  id bigserial primary key,
  slug text not null,
  at timestamptz not null default now(),
  ok boolean not null,
  note text
);
create index if not exists ability_run_slug on ability_run (slug, at desc);`;

const db = () => open("abilities", TABLE);

export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function path(slug: string) {
  if (!SLUG.test(slug)) throw new Error(`Invalid ability slug "${slug}": lowercase letters, digits and dashes only.`);
  return `abilities/${slug}.md`;
}

/** Markdown is the storage format so the ability is readable and diffable, not just replayable. */
export function render(ability: Ability) {
  const list = (items: string[]) => (items.length ? items.map((item) => `- ${item}`).join("\n") : "- (none)");
  const steps = ability.steps
    .map((step, i) => [`${i + 1}. ${step.do}`, step.check ? `   - check: ${step.check}` : null].filter(Boolean).join("\n"))
    .join("\n");
  return `---
name: ${ability.name}
when: ${ability.when}
confirmed: ${ability.confirmed}
created: ${ability.created}
updated: ${ability.updated}
requires: ${JSON.stringify(ability.requires)}
---

# ${ability.name}

## When to use it

${ability.when}

## Steps

${steps}

## Proof it works

${ability.check}

## Requires

${list(ability.requires)}

<!-- Written by b's grow_ability tool. Edit the parts by hand if a step drifts; a replay that no longer
     matches the checks below is a bug report, not an ability. -->
`;
}

const field = (text: string, key: string) => {
  const match = text.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1]!.trim() : undefined;
};

export function parse(slug: string, text: string): Ability {
  const body = text.replace(/^---[\s\S]*?---\n/, "");
  const section = (heading: string) => {
    const match = body.match(new RegExp(`##\\s+${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`));
    return match ? match[1]!.trim() : "";
  };
  // Steps are numbered lines; an indented "check:" belongs to the step above it.
  const steps: AbilityStep[] = [];
  for (const line of section("Steps").split("\n")) {
    const step = line.match(/^\d+\.\s+(.*)$/);
    if (step) steps.push({ do: step[1]!.trim() });
    const check = line.match(/^\s+-\s+check:\s*(.*)$/);
    if (check && steps.length) steps[steps.length - 1]!.check = check[1]!.trim();
  }
  let requires: string[] = [];
  try {
    requires = JSON.parse(field(text, "requires") ?? "[]");
  } catch {
    requires = [];
  }
  return {
    slug,
    name: field(text, "name") ?? slug,
    when: field(text, "when") ?? "",
    steps,
    requires,
    check: section("Proof it works"),
    confirmed: Number(field(text, "confirmed") ?? 0) || 0,
    created: field(text, "created") ?? "",
    updated: field(text, "updated") ?? "",
  };
}

/** Records one replay attempt, so an ability that stopped working shows up instead of being trusted. */
export async function recordRun(slug: string, ok: boolean, note?: string) {
  const pool = await db();
  await pool.query(`insert into ability_run (slug, ok, note) values ($1, $2, $3)`, [slug, ok, note?.slice(0, 2000) ?? null]);
}

export interface AbilityStats {
  slug: string;
  runs: number;
  failures: number;
  lastRunAt: string | null;
  lastOk: boolean | null;
}

/** Per-ability run history, newest state per slug. Abilities with no runs are absent. */
export async function stats(slug?: string): Promise<AbilityStats[]> {
  const pool = await db();
  const { rows } = await pool.query(
    `select slug,
            count(*)::int as runs,
            count(*) filter (where not ok)::int as failures,
            max(at) as last_run_at,
            (array_agg(ok order by at desc))[1] as last_ok
       from ability_run
      ${slug ? "where slug = $1" : ""}
      group by slug
      order by max(at) desc`,
    slug ? [slug] : [],
  );
  return rows.map((r) => ({
    slug: r.slug,
    runs: r.runs,
    failures: r.failures,
    lastRunAt: r.last_run_at instanceof Date ? r.last_run_at.toISOString() : r.last_run_at,
    lastOk: r.last_ok,
  }));
}
