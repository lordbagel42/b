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
import { db as open } from "../db.js";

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
alter table ability_run add column if not exists correction_id text,
  add column if not exists kind text not null default 'run',
  add column if not exists detail jsonb not null default '{}',
  add column if not exists undone_at timestamptz;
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
    params: list<AbilityParam>("params")
      .filter((p) => p && typeof p.name === "string")
      .map((p) => ({ ...p, enum: p.enum ?? [] })),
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
export async function grow(input: Grown, why?: string, automatic = false) {
  const repo = await import("../memory/memory-repo.js");
  const file = path(input.slug);
  const existing = await repo.readFile(file);
  const now = new Date().toISOString();
  const before = existing ? parse(input.slug, existing.content) : undefined;
  if (automatic && before?.retired) throw new Error("Automatic learning cannot revive a disabled ability.");
  const run = input.run ?? before?.run ?? [];
  const params = input.params ?? before?.params ?? [];
  const examples = (input.examples ?? before?.examples ?? []).slice(-6);
  const broken = examples.find((example) => !reproduces(run, example));
  if (broken)
    throw new Error(
      `The calls don't reproduce a call that worked before, with ${JSON.stringify(broken.args)}: ${JSON.stringify(broken.calls)}`,
    );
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
  const repo = await import("../memory/memory-repo.js");
  const files = (await repo.listFiles(signal)).filter((f) => f.path.startsWith("abilities/") && f.path.endsWith(".md"));
  return (await repo.readListed(files, signal)).map((f) => parse(f.path.slice("abilities/".length, -".md".length), f.content));
}

export type Decision = {
  reason?: string;
  phrase?: string | null;
  args?: Record<string, unknown>;
  calls?: string[];
  revision?: string;
  token?: string;
};

export async function decision(
  slug: string,
  kind: "learned" | "updated" | "dispatch" | "skipped" | "disabled",
  why: string,
  detail: Decision = {},
) {
  await (
    await db()
  ).query(`insert into ability_run (slug, ok, kind, note, detail) values ($1, true, $2, $3, $4)`, [
    slug,
    kind,
    why.slice(0, 400),
    JSON.stringify(detail),
  ]);
}

export async function recordRun(slug: string, ok: boolean, note?: string, correctionId?: string, detail: Decision = {}) {
  const pool = await db();
  if (correctionId) await phrasesDb();
  // Only a newly inserted correction may switch off a shortcut. Its unique token binds undo
  // to this exact disable, even if the same phrase is later learned again with identical args.
  const {
    rows: [saved],
  } = await pool.query(
    `with saved as (
    insert into ability_run (slug, ok, note, correction_id, kind, detail)
    values ($1, $2, $3, $4, $5, $6) on conflict do nothing returning id, detail
  )${
    correctionId
      ? `, stopped as (
    update ability_phrase p set disabled_at = now(), disabled_why = $3, token = (s.detail->>'token')::uuid
    from saved s where p.slug = $1 and p.phrase = s.detail->>'phrase' and p.args = s.detail->'args'
      and p.disabled_at is null returning p.token
  )`
      : ""
  } select id, ${correctionId ? "exists(select from stopped)" : "false"} as disabled from saved`,
    [
      slug,
      ok,
      note?.slice(0, 2000) ?? null,
      correctionId ?? null,
      correctionId ? "correction" : "run",
      JSON.stringify(correctionId ? { ...detail, token: crypto.randomUUID() } : detail),
    ],
  );
  const result = { disabled: !!saved?.disabled, id: saved?.id as string | undefined };
  if (ok) return { ...result, retired: false };
  const { rows } = await pool.query(
    `select ok from ability_run where slug = $1 and kind in ('run','correction') and undone_at is null order by at desc, id desc limit 2`,
    [slug],
  );
  if (rows.length < 2 || rows.some((r) => r.ok)) return { ...result, retired: false };
  return { ...result, retired: await retire(slug, "failed twice in a row", detail.revision) };
}

export async function retire(slug: string, why: string, revision?: string) {
  const repo = await import("../memory/memory-repo.js");
  const file = await repo.readFile(path(slug));
  if (!file || (revision && revision !== file.sha)) return false;
  const ability = parse(slug, file.content);
  if (ability.retired) return false;
  ability.retired = `${new Date().toISOString()} ${why}`;
  ability.confirmed = 0;
  await repo.writeFile(path(slug), render(ability), `Retire ability ${slug}: ${why}`.slice(0, 200), file.sha);
  await disablePhrases({ slug }, why);
  await decision(slug, "disabled", why);
  return true;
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
alter table ability_phrase add column if not exists token uuid not null default gen_random_uuid();
create index if not exists ability_phrase_slug on ability_phrase (slug);`;
let migrated: Promise<void> | undefined;
// Saved before phrases were canonical, a row could hold "turn the lights on". Rewrite each to its
// canonical key once per process; a row whose key is already taken by another stays as it was.
async function migrate(pool: Awaited<ReturnType<typeof open>>) {
  const { rows } = await pool.query<{ phrase: string }>(`select phrase from ability_phrase`);
  for (const { phrase } of rows) {
    const key = phraseOf(phrase);
    if (key && key !== phrase) {
      await pool.query(
        `update ability_phrase set phrase = $2 where phrase = $1 and not exists (select from ability_phrase where phrase = $2)`,
        [phrase, key],
      );
    }
  }
}
const phrasesDb = async () => {
  const pool = await open("ability-phrases", PHRASES);
  // A failure never blocks lookups or writes; old rows miss until the next call retries it.
  await (migrated ??= migrate(pool).catch((error) => {
    migrated = undefined;
    console.error("phrase key migration failed", error);
  }));
  return pool;
};

const FILLER =
  /^(?:(?:hey|hi|ok|okay|yo|so|um+|uh+|and|alright|all right)\s+)*(?:(?:b|bee)\s+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?|\s+(?:please|for me|thanks|thank you)$/g;
const CONTEXTUAL = /\b(it|its|them|they|that|this|those|these|again|back|same|too|also|instead|other|one)\b/;

// Words that change nothing about a command, dropped from the key: "turn on lights" is "turn on the lights".
const ARTICLES = new Set(["the", "a", "an"]);
// "turn the lights on" says "turn on the lights" with the particle moved to the end. Only these verbs,
// and only a particle at the very end, so "is the light on" keeps its meaning.
const PHRASAL = /^(turn|switch|shut|power|flip|put|crank|dim|bring|start|warm|cool|heat|light) (.+) (on|off|up|down)$/;

/**
 * A message as a phrase key: lowercase words, filler, punctuation and articles gone, and a phrasal
 * verb's particle moved next to it, so "turn the lights on" and "turn on the lights" are one key. Null
 * when it can't be one. Applying it to a key gives the same key.
 */
export function phraseOf(text: string) {
  let phrase = text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9%#+.\s-]/g, " ")
    .replace(/[.]+(\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 3; i++) phrase = phrase.replace(FILLER, "").trim();
  const words = phrase.split(" ").filter((word) => word && !ARTICLES.has(word));
  if (!words.length || words.length > 10) return null;
  return words
    .join(" ")
    .replace(PHRASAL, (whole, verb: string, rest: string, particle: string) =>
      rest.split(" ").includes(particle) ? whole : `${verb} ${particle} ${rest}`,
    );
}

/**
 * The same command with an enum argument swapped: "turn on lights" with state On gives "turn off lights"
 * with state Off. Only when the argument's value is one word that appears exactly once in the phrase.
 */
export function siblings(phrase: string, args: Record<string, unknown>, params: AbilityParam[]) {
  const words = phrase.split(" ");
  const out: { phrase: string; args: Record<string, unknown> }[] = [];
  for (const param of params) {
    const value = args[param.name];
    if (typeof value !== "string" || param.enum.length < 2 || !param.enum.includes(value)) continue;
    const at = words.flatMap((word, i) => (word === value.toLowerCase() ? [i] : []));
    if (at.length !== 1) continue;
    for (const other of param.enum) {
      if (other === value || !/^[a-z0-9]+$/i.test(other)) continue;
      const swapped = phraseOf(words.map((word, i) => (i === at[0] ? other.toLowerCase() : word)).join(" "));
      if (swapped) out.push({ phrase: swapped, args: { ...args, [param.name]: other } });
    }
  }
  return out;
}

/** Saves an inferred phrase only where nothing is saved yet, so it never replaces or revives one. */
export async function recordSibling(p: Phrase, from: string) {
  if (!selfContained(p.phrase)) return false;
  await db();
  const { rows } = await (
    await phrasesDb()
  ).query(
    `with mapping as (
       insert into ability_phrase (phrase, slug, args, reply) values ($1, $2, $3, $4) on conflict (phrase) do nothing returning *
     ), logged as (
       insert into ability_run (slug, ok, kind, note, detail)
       select slug, true, 'shortcut', 'Inferred from a sibling phrase', jsonb_build_object('phrase', phrase, 'args', args, 'from', $5::text) from mapping
     ) select phrase from mapping`,
    [p.phrase, p.slug, JSON.stringify(p.args), p.reply.slice(0, 200), from],
  );
  return rows.length > 0;
}

/** Whether a phrase means the same thing whenever it's said, so it can be dispatched. */
export function selfContained(phrase: string) {
  // A confirmation answers the preceding question, even if an ability ran successfully.
  return (
    !CONTEXTUAL.test(phrase) &&
    !/^(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|right|alright|all right|correct|please|go ahead|sounds good|affirmative|mm hmm|mhm|uh huh|\d+%?)$/.test(
      phrase,
    )
  );
}

export type Phrase = { phrase: string; slug: string; args: Record<string, unknown>; reply: string };

export async function findPhrase(phrase: string): Promise<Phrase | null> {
  // Older calls may already have taught a confirmation as a standalone command.
  if (!selfContained(phrase)) return null;
  const state = /^turn (on|off) light$/.exec(phrase)?.[1];
  const opposite = state === "on" ? "off" : "on";
  const inverse = `turn ${opposite} light`;
  const keys = state ? [phrase, `${phrase}s`, inverse, `${inverse}s`] : [phrase];
  const { rows } = await (
    await phrasesDb()
  ).query<Phrase & { disabled_at: Date | null }>(
    `select phrase, slug, args, reply, disabled_at from ability_phrase where phrase in (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    keys,
  );
  const saved = new Map(rows.map(({ disabled_at, ...row }) => [row.phrase, disabled_at ? null : row]));
  const exact = saved.get(phrase);
  if (exact !== undefined || !state) return exact ?? null;

  // "Light" needn't mean "lights". Only borrow a verified plural action when both
  // spellings of the reverse command already use that same single switch.
  const action = saved.get(`${phrase}s`);
  const single = saved.get(inverse);
  const plural = saved.get(`${inverse}s`);
  if (!action || !single || !plural || action.slug !== single.slug || action.slug !== plural.slug) return null;
  if ([action, single, plural].some((row) => Object.keys(row.args).length !== 1)) return null;
  const [param, value] = Object.entries(action.args)[0]!;
  const reverse = single.args[param];
  if (typeof value !== "string" || value.toLowerCase() !== state) return null;
  if (typeof reverse !== "string" || reverse.toLowerCase() !== opposite || reverse !== plural.args[param]) return null;
  return { ...action, phrase };
}

/**
 * Remembers that a phrase ran an ability with these arguments. A phrase turned off by a correction
 * stays off for the mapping that was wrong, and comes back only for a different one.
 */
export async function recordPhrase(p: Phrase) {
  if (!selfContained(p.phrase)) return false;
  await db();
  const { rowCount, rows } = await (
    await phrasesDb()
  ).query(
    `with mapping as (
     insert into ability_phrase (phrase, slug, args, reply, uses, last_used_at) values ($1, $2, $3, $4, 1, now())
     on conflict (phrase) do update set slug = $2, args = $3, reply = case when $4 = '' then ability_phrase.reply else $4 end,
       token = case when ability_phrase.slug = $2 and ability_phrase.args = $3 then ability_phrase.token else gen_random_uuid() end,
       uses = case when ability_phrase.slug = $2 and ability_phrase.args = $3 then ability_phrase.uses + 1 else 1 end, last_used_at = now(),
       disabled_at = null, disabled_why = null
     where ability_phrase.disabled_at is null or (ability_phrase.disabled_why is distinct from 'Disabled by owner'
       and (ability_phrase.slug <> $2 or ability_phrase.args <> $3::jsonb)) returning *
    ), logged as (
      insert into ability_run (slug, ok, kind, note, detail)
      select slug, true, 'shortcut', 'Saved after a successful action', jsonb_build_object('phrase',phrase,'args',args)
      from mapping where uses = 1
    ) select uses from mapping`,
    [p.phrase, p.slug, JSON.stringify(p.args), p.reply.slice(0, 200)],
  );
  if (rows[0]?.uses === 1) return "new";
  return (rowCount ?? 0) > 0;
}

export async function forgetPhrases(slug: string) {
  await (await phrasesDb()).query(`delete from ability_phrase where slug = $1`, [slug]);
}

export async function disablePhrases(match: { phrase?: string; slug?: string }, why: string) {
  if (!match.phrase && !match.slug) return 0;
  const { rowCount } = await (
    await phrasesDb()
  ).query(
    `update ability_phrase set disabled_at = now(), disabled_why = $3, token = gen_random_uuid()
     where disabled_at is null and ($1::text is null or phrase = $1) and ($2::text is null or slug = $2)`,
    [match.phrase ?? null, match.slug ?? null, why.slice(0, 300)],
  );
  return rowCount ?? 0;
}

export type Shortcut = Phrase & { token: string; uses: number; disabled_why: string | null };
export type HistoryEntry = {
  id: string;
  at: Date;
  kind: string;
  ok: boolean;
  note: string | null;
  detail: Decision;
  undone_at: Date | null;
};

export async function inspect(slug: string) {
  const repo = await import("../memory/memory-repo.js");
  const file = await repo.readFile(path(slug));
  if (!file) return null;
  const pool = await db();
  await phrasesDb();
  const [shortcuts, history] = await Promise.all([
    pool.query<Shortcut>(
      `select phrase, slug, args, reply, token, uses, disabled_why from ability_phrase
      where slug = $1 order by last_used_at desc nulls last, phrase`,
      [slug],
    ),
    pool.query<HistoryEntry>(
      `select id::text, at, case when correction_id is not null then 'correction' else kind end as kind,
      ok, case when kind = 'run' then detail->>'reason' else note end as note, detail, undone_at
      from ability_run where slug = $1 order by at desc, ability_run.id desc limit 30`,
      [slug],
    ),
  ]);
  return { ability: parse(slug, file.content), revision: file.sha, shortcuts: shortcuts.rows, history: history.rows };
}

export type Control = "disable" | "stop" | "rename" | "undo";

/** Cards are snapshots, not authority to mutate a future definition or a replacement mapping. */
export async function control(slug: string, revision: string, action: Control, token?: string, replacement?: string) {
  const stale = "Nothing changed. This ability or shortcut changed, is disabled, or was already corrected. Inspect it again.";
  if (!revision) return stale;
  if (action === "disable") return (await retire(slug, "Disabled by owner", revision)) ? "Disabled the ability and its shortcuts." : stale;
  if (!token || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token)) return stale;
  const repo = await import("../memory/memory-repo.js");
  const file = await repo.readFile(path(slug));
  if (!file || file.sha !== revision || parse(slug, file.content).retired) return stale;
  const pool = await db();
  await phrasesDb();
  if (action === "undo") {
    const { rowCount } = await pool.query(
      `with restored as (
      update ability_phrase p set disabled_at = null, disabled_why = null, token = gen_random_uuid()
      from ability_run r where p.slug = $1 and p.token = $2::uuid and p.disabled_at is not null
        and r.slug = p.slug and r.kind = 'correction' and r.undone_at is null and r.detail->>'revision' = $3
        and r.detail->>'token' = p.token::text and r.detail->>'phrase' = p.phrase and r.detail->'args' = p.args
        and not exists (select from ability_run later where later.slug = r.slug and later.kind = 'correction'
          and later.id > r.id and later.detail->>'phrase' = p.phrase)
      returning r.id
    ) update ability_run set undone_at = now() where id in (select id from restored)`,
      [slug, token, revision],
    );
    return rowCount ? "Undid that correction and restored the shortcut. Nothing ran." : stale;
  }
  const next = action === "rename" ? phraseOf(replacement ?? "") : null;
  if (action === "rename" && (!next || !selfContained(next))) return "Choose a self-contained command of ten words or fewer.";
  try {
    const { rowCount } = await pool.query(
      `with changed as (
      update ability_phrase set phrase = coalesce($3, phrase), token = gen_random_uuid(),
        disabled_at = case when $3::text is null then now() end,
        disabled_why = case when $3::text is null then 'Disabled by owner' end
      where slug = $1 and token = $2::uuid and disabled_at is null returning phrase, args
    ) insert into ability_run (slug, ok, kind, note, detail)
      select $1, true, 'shortcut', $4, jsonb_build_object('phrase',phrase,'args',args) from changed`,
      [slug, token, next, next ? "Renamed by owner" : "Disabled by owner"],
    );
    return rowCount ? (next ? `Changed the shortcut to “${next}”.` : "Disabled this shortcut. The ability is still available.") : stale;
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return "That phrase is already taken. Nothing changed.";
    throw error;
  }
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
      where kind in ('run','correction') and undone_at is null ${slug ? "and slug = $1" : ""}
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
