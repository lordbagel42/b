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

/** One MCP tool call, such as executor's `call`. In an ability's `run`, strings may hold {{param}} slots. */
export interface AbilityCall {
  server: string;
  tool: string;
  input: Record<string, unknown>;
}

/** A value the do_ tool takes, such as on/off or a brightness, filled into the saved calls' {{name}} slots. */
export interface AbilityParam {
  name: string;
  type: "string" | "number" | "boolean";
  /** For strings: the only values allowed. Empty means any. */
  enum: string[];
  description: string;
}

/** Arguments that ran and the exact calls they made. Every saved template must reproduce all of them. */
export interface AbilityExample {
  args: Record<string, unknown>;
  calls: AbilityCall[];
}

export interface Ability {
  slug: string;
  name: string;
  /** One line: when to reach for this instead of thinking it through again. */
  when: string;
  steps: AbilityStep[];
  /** The calls that do the whole job. An ability with these becomes a tool that replays them in one step. */
  run: AbilityCall[];
  params: AbilityParam[];
  /** What b says after a replay that worked, with {{param}} slots, such as "Lights {{state}}." */
  reply: string;
  examples: AbilityExample[];
  /** Why and when it stopped being offered, after failing twice in a row; empty while it's in use. */
  retired: string;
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
alter table ability_run add column if not exists correction_id text;
create unique index if not exists ability_run_correction on ability_run (correction_id) where correction_id is not null;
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
run: ${JSON.stringify(ability.run)}
params: ${JSON.stringify(ability.params)}
reply: ${ability.reply.replace(/\s+/g, " ")}
examples: ${JSON.stringify(ability.examples)}
retired: ${ability.retired.replace(/\s+/g, " ")}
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
  // [ \t]*, not \s*: an empty field must not swallow the next line.
  const match = text.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
  return match?.[1]?.trim() || undefined;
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
  const list = <T>(key: string): T[] => {
    try {
      const value = JSON.parse(field(text, key) ?? "[]");
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  return {
    slug,
    name: field(text, "name") ?? slug,
    when: field(text, "when") ?? "",
    steps,
    run: list<AbilityCall>("run").filter((call) => call && typeof call.server === "string" && typeof call.tool === "string"),
    params: list<AbilityParam>("params").filter((p) => p && typeof p.name === "string").map((p) => ({ ...p, enum: p.enum ?? [] })),
    reply: field(text, "reply") ?? "",
    examples: list<AbilityExample>("examples"),
    retired: field(text, "retired") ?? "",
    requires: list<string>("requires"),
    check: section("Proof it works"),
    confirmed: Number(field(text, "confirmed") ?? 0) || 0,
    created: field(text, "created") ?? "",
    updated: field(text, "updated") ?? "",
  };
}

type Grown = Pick<Ability, "slug" | "when" | "steps" | "check"> &
  Partial<Pick<Ability, "name" | "requires" | "run" | "params" | "reply" | "examples">>;

/** Saves a new ability or replaces one, as one commit in the memory repo. Growing it again un-retires it. */
export async function grow(input: Grown, why?: string) {
  const repo = await import("./memory-repo.js");
  const file = path(input.slug);
  const existing = await repo.readFile(file);
  const now = new Date().toISOString();
  const before = existing ? parse(input.slug, existing.content) : undefined;
  const run = input.run ?? before?.run ?? [];
  const params = input.params ?? before?.params ?? [];
  const examples = (input.examples ?? before?.examples ?? []).slice(-6);
  const broken = examples.find((example) => !reproduces(run, example));
  if (broken) throw new Error(`The calls don't reproduce a call that worked before, with ${JSON.stringify(broken.args)}: ${JSON.stringify(broken.calls)}`);
  const entry: Ability = {
    slug: input.slug,
    name: input.name ?? before?.name ?? input.slug,
    when: input.when,
    steps: input.steps,
    run,
    params,
    reply: input.reply ?? before?.reply ?? "",
    examples,
    retired: "",
    requires: input.requires ?? before?.requires ?? [],
    check: input.check,
    // A rewritten ability starts over: the old confirmations proved the old steps.
    confirmed: 0,
    created: before?.created || now,
    updated: now,
  };
  const result = await repo.writeFile(file, render(entry), why ?? `${existing ? "Update" : "Add"} ability: ${entry.name}`, existing?.sha);
  // A changed ability may do something else now, so phrases learned for the old one go.
  if (existing) await forgetPhrases(input.slug).catch((error) => console.error("clearing phrases failed", error));
  return { committed: result.commit, ability: entry, replaced: !!existing };
}

/**
 * Fills {{name}} slots in saved calls with arguments. A string that is only a slot takes the
 * argument's own type, so {{brightness}} can become a number; a slot inside text becomes text.
 */
export function fill<T>(template: T, args: Record<string, unknown>): T {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const whole = value.match(/^\{\{(\w+)\}\}$/);
      if (whole && whole[1]! in args) return args[whole[1]!];
      return value.replace(/\{\{(\w+)\}\}/g, (slot, name: string) => (name in args ? String(args[name]) : slot));
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(template) as T;
}

// Executor's home-assistant app is a proxy for Home Assistant's own MCP server, so a saved call
// through it can go straight there: one hop instead of two. Executor names a tool
// <namespace>__<tool>; Home Assistant names it <tool>.
export function direct(call: AbilityCall): AbilityCall | null {
  if (call.server !== "executor" || call.tool !== "call") return null;
  const calls = (call.input as { calls?: unknown }).calls;
  const only = Array.isArray(calls) ? (calls.length === 1 ? calls[0] : null) : calls;
  const target = only as { path?: unknown; input?: unknown } | null;
  const tool = typeof target?.path === "string" ? target.path.match(/^tools\["home-assistant"\]\.(?:\w+__)?(\w+)$/)?.[1] : undefined;
  if (!tool) return null;
  return { server: "home-assistant", tool, input: (target!.input ?? {}) as Record<string, unknown> };
}

/** JSON with sorted keys, so two calls compare equal however their keys were ordered. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Whether filling the template with an example's arguments gives exactly the calls that ran. */
export function reproduces(run: AbilityCall[], example: AbilityExample) {
  return canonical(fill(run, example.args)) === canonical(example.calls);
}

/** Every ability in the memory repo, parsed. */
export async function all(signal?: AbortSignal) {
  const repo = await import("./memory-repo.js");
  const files = (await repo.listFiles(signal)).filter((f) => f.path.startsWith("abilities/") && f.path.endsWith(".md"));
  return (await repo.readListed(files, signal)).map((f) => parse(f.path.slice("abilities/".length, -".md".length), f.content));
}

/**
 * Records one replay attempt, so an ability that stopped working shows up instead of being trusted.
 * Two failures in a row retire it: its do_ tool and phrases stop, and growing it again brings it back.
 */
export async function recordRun(slug: string, ok: boolean, note?: string, correctionId?: string) {
  const pool = await db();
  // A retry after a failed retirement or queue checkpoint is still just one strike.
  await pool.query(`insert into ability_run (slug, ok, note, correction_id) values ($1, $2, $3, $4) on conflict do nothing`, [
    slug, ok, note?.slice(0, 2000) ?? null, correctionId ?? null,
  ]);
  if (ok) return { retired: false };
  const { rows } = await pool.query(`select ok from ability_run where slug = $1 order by at desc, id desc limit 2`, [slug]);
  if (rows.length < 2 || rows.some((r) => r.ok)) return { retired: false };
  await retire(slug, `failed twice in a row, last: ${(note ?? "").slice(0, 200)}`);
  return { retired: true };
}

async function retire(slug: string, why: string) {
  await disablePhrases({ slug }, why);
  const repo = await import("./memory-repo.js");
  const file = await repo.readFile(path(slug));
  if (!file) return;
  const ability = parse(slug, file.content);
  if (ability.retired) return;
  ability.retired = `${new Date().toISOString()} ${why}`;
  ability.confirmed = 0;
  await repo.writeFile(path(slug), render(ability), `Retire ability ${slug}: ${why}`.slice(0, 200), file.sha);
}

// Phrases: exact things the owner said that an ability answered, with the arguments it took. A
// message that is one of them runs the ability with no model call at all (see agent.ts). Only
// self-contained commands qualify: "turn them off" means something different every time.
const PHRASES = `create table if not exists ability_phrase (
  phrase text primary key,
  slug text not null,
  args jsonb not null,
  reply text not null,
  uses int not null default 0,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  disabled_at timestamptz,
  disabled_why text
);
create index if not exists ability_phrase_slug on ability_phrase (slug);`;
const phrasesDb = () => open("ability-phrases", PHRASES);

const FILLER = /^(?:(?:hey|hi|ok|okay|yo|so|um+|uh+|and|alright|all right)\s+)*(?:(?:b|bee)\s+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?|\s+(?:please|for me|thanks|thank you)$/g;
const CONTEXTUAL = /\b(it|its|them|they|that|this|those|these|again|back|same|too|also|instead|other|one)\b/;

/** A message as a phrase key: lowercase words, filler and punctuation gone. Null when it can't be one. */
export function phraseOf(text: string) {
  let phrase = text.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9%#+.\s-]/g, " ").replace(/[.]+(\s|$)/g, " ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i++) phrase = phrase.replace(FILLER, "").trim();
  const words = phrase.split(" ").filter(Boolean);
  return words.length && words.length <= 10 ? words.join(" ") : null;
}

/** Whether a phrase means the same thing whenever it's said, so it can be dispatched. */
export function selfContained(phrase: string) {
  return !CONTEXTUAL.test(phrase);
}

export type Phrase = { phrase: string; slug: string; args: Record<string, unknown>; reply: string };

export async function findPhrase(phrase: string): Promise<Phrase | null> {
  const { rows } = await (await phrasesDb()).query(
    `select phrase, slug, args, reply from ability_phrase where phrase = $1 and disabled_at is null`,
    [phrase],
  );
  return (rows[0] as Phrase | undefined) ?? null;
}

/**
 * Remembers that a phrase ran an ability with these arguments. A phrase turned off by a correction
 * stays off for the mapping that was wrong, and comes back only for a different one.
 */
export async function recordPhrase(p: Phrase) {
  if (!selfContained(p.phrase)) return false;
  const { rowCount } = await (await phrasesDb()).query(
    `insert into ability_phrase (phrase, slug, args, reply, uses, last_used_at) values ($1, $2, $3, $4, 1, now())
     on conflict (phrase) do update set slug = $2, args = $3, reply = case when $4 = '' then ability_phrase.reply else $4 end,
       uses = case when ability_phrase.slug = $2 and ability_phrase.args = $3 then ability_phrase.uses + 1 else 1 end, last_used_at = now(),
       disabled_at = null, disabled_why = null
     where ability_phrase.disabled_at is null or ability_phrase.slug <> $2 or ability_phrase.args <> $3::jsonb`,
    [p.phrase, p.slug, JSON.stringify(p.args), p.reply.slice(0, 200)],
  );
  return (rowCount ?? 0) > 0;
}

export async function forgetPhrases(slug: string) {
  await (await phrasesDb()).query(`delete from ability_phrase where slug = $1`, [slug]);
}

export async function disablePhrases(match: { phrase?: string; slug?: string }, why: string) {
  if (!match.phrase && !match.slug) return 0;
  const { rowCount } = await (await phrasesDb()).query(
    `update ability_phrase set disabled_at = now(), disabled_why = $3
     where disabled_at is null and ($1::text is null or phrase = $1) and ($2::text is null or slug = $2)`,
    [match.phrase ?? null, match.slug ?? null, why.slice(0, 300)],
  );
  return rowCount ?? 0;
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
