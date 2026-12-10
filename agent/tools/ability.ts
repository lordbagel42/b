import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import type { AbilityCall } from "../lib/abilities.js";
import { isOwner } from "../lib/owner.js";

// Learned abilities: procedures b grew onto itself, stored as Markdown in the memory repo with run
// history in Postgres. An ability that saved the exact MCP calls that did the job also becomes its
// own tool, do_<slug>, which replays those calls in one step: "turn on the lights" is one tool call
// instead of a note search, a tool search, and a guess at the arguments.

const ability = defineTool({
  description: `Your learned abilities: procedures you worked out once and can now repeat without thinking
it through again. An ability with saved calls is also its own tool, do_<slug>, that replays them in one step;
call that directly when the request matches. New ones are also learned on their own after you finish a
multi-step job, so check the list before growing a duplicate.

  - action "list": every ability you have, with run counts.
  - action "show": one ability in full, including its steps, saved calls, and the check that proved it.
  - action "grow": save a new ability, or replace one that's wrong. Give the steps, what each one checks,
    and the call that proved it works. When the whole job is one or more MCP calls (such as executor's
    \`call\` with an exact path and input), put them in \`run\`, copied exactly from the calls that
    worked, so it becomes a do_ tool. When your owner corrects what an ability did ("no, only the strip"),
    grow it again with the fix, or prune it.
  - action "run": record a by-hand replay of an ability without saved calls (ok or not), so a broken one
    shows up instead of being trusted. do_ tools record their own runs.
  - action "prune": delete an ability that is wrong or no longer needed.`,
  inputSchema: z
    .object({
      action: z.enum(["list", "show", "grow", "run", "prune"]),
      slug: z.string().optional().describe("Lowercase letters, digits and dashes, e.g. lights-on."),
      name: z.string().optional().describe('Short human name, e.g. "Turn on the strip light in raygen\'s room".'),
      when: z.string().optional().describe("One line: the requests this answers, in the words people use."),
      steps: z
        .array(
          z.object({
            do: z.string().describe("What the step does, in the imperative."),
            check: z.string().optional().describe("How to tell this step worked."),
          }),
        )
        .optional()
        .describe("Ordered steps. The final step should have a check."),
      run: z
        .array(
          z.object({
            server: z.string().describe("The connection, such as executor or atom."),
            tool: z.string().describe("The MCP tool name without the connection prefix, such as call."),
            input: z.record(z.string(), z.unknown()).describe("The exact arguments that worked."),
          }),
        )
        .optional()
        .describe("For grow: MCP calls that do the whole job, replayed in order by do_<slug>."),
      requires: z.array(z.string()).optional().describe("Tools, hosts or commands the steps assume exist."),
      check: z.string().optional().describe("The command or tool call that proved this works, and what it printed."),
      ok: z.boolean().optional().describe('For action "run": did the replay work?'),
      note: z.string().optional().describe('For action "run": what happened, especially on failure.'),
    })
    .refine((v) => (v.action === "list" ? true : !!v.slug), {
      message: "slug is required for every action except list",
    })
    .refine((v) => v.action !== "grow" || (!!v.when && !!v.steps?.length && !!v.check), {
      message: "grow needs when, at least one step, and the check that proved it",
    }),
  availableInSubagents: false,
  label: { start: ({ action, name, slug }) => `${action === "list" ? "Checking" : action === "grow" ? "Saving" : action === "run" ? "Recording" : action === "prune" ? "Removing" : "Reading"} ${name ?? slug ?? ""}`.trim() },
  async execute(input) {
    const lib = await import("../lib/abilities.js");
    const repo = await import("../lib/memory-repo.js");

    if (input.action === "list") {
      const [abilities, counts] = await Promise.all([lib.all(), lib.stats()]);
      const byslug = new Map(counts.map((c) => [c.slug, c]));
      return {
        abilities: abilities.map((a) => ({
          slug: a.slug,
          name: a.name,
          when: a.when,
          steps: a.steps.length,
          tool: a.run.length ? toolName(a.slug) : null,
          confirmed: a.confirmed,
          ...(byslug.get(a.slug) ?? { runs: 0, failures: 0, lastRunAt: null, lastOk: null }),
        })),
      };
    }

    const slug = input.slug!;
    const path = lib.path(slug);

    if (input.action === "show") {
      const file = await repo.readFile(path);
      if (!file) return { error: `No ability called "${slug}".` };
      const parsed = lib.parse(slug, file.content);
      const [history] = await lib.stats(slug);
      return { ability: parsed, runs: history ?? null, file: path };
    }

    if (input.action === "grow") {
      const unknown = input.run?.find((call) => !SERVERS.includes(call.server));
      if (unknown) return { error: `"${unknown.server}" isn't one of your connections (${SERVERS.join(", ")}).` };
      return lib.grow({ ...input, slug, when: input.when!, steps: input.steps!, check: input.check!, run: input.run as AbilityCall[] | undefined });
    }

    if (input.action === "run") {
      if (input.ok === undefined) return { error: "run needs ok: true or false." };
      const file = await repo.readFile(path);
      if (!file) return { error: `No ability called "${slug}".` };
      await lib.recordRun(slug, input.ok, input.note);
      // Confirmed only counts verified successes; a failure resets the streak so the number means something.
      const parsed = lib.parse(slug, file.content);
      parsed.confirmed = input.ok ? parsed.confirmed + 1 : 0;
      parsed.updated = new Date().toISOString();
      const message = input.ok
        ? `Ability ${slug}: replay confirmed (${parsed.confirmed})`
        : `Ability ${slug}: replay failed, confirmations reset`;
      await repo.writeFile(path, lib.render(parsed), message, file.sha);
      const [history] = await lib.stats(slug);
      return { recorded: input.ok, ability: { slug, confirmed: parsed.confirmed }, runs: history ?? null };
    }

    // prune
    const file = await repo.readFile(path);
    if (!file) return { error: `No ability called "${slug}".` };
    const result = await repo.deleteFile(path, `Remove ability: ${slug}`);
    return { removed: true, committed: result.commit };
  },
});

const SERVERS = ["atom", "executor", "github", "observe", "vercel"];

// Tool names stop at 64 characters; slugs can reach 63.
const toolName = (slug: string) => `do_${slug}`.slice(0, 64);

// An MCP result that reports failure. Executor answers isError: false with its own status and
// execution.ok, so those count too.
function failed(result: { isError?: boolean; structuredContent?: unknown }) {
  if (result.isError) return true;
  const s = result.structuredContent as { status?: string; execution?: { ok?: boolean } } | undefined;
  return (s?.status !== undefined && s.status !== "completed") || s?.execution?.ok === false;
}

const brief = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text;
};

async function replay(slug: string, calls: AbilityCall[], ctx: ToolContext) {
  const { withMcpClient } = await import("../lib/mcp-servers.js");
  const { recordRun } = await import("../lib/abilities.js");
  const results: { call: string; ok: boolean; result: string }[] = [];
  for (const call of calls) {
    const result = await withMcpClient(call.server as never, ctx, (client) =>
      client.callTool({ name: call.tool, arguments: call.input }, { signal: ctx.abortSignal }),
    );
    const ok = !failed(result);
    results.push({ call: `${call.server}__${call.tool}`, ok, result: brief(result.structuredContent ?? result.content) });
    if (!ok) break;
  }
  const ok = results.length === calls.length && results.every((r) => r.ok);
  await recordRun(slug, ok, ok ? undefined : results.at(-1)?.result).catch((error) => console.error("recording an ability run failed", error));
  return ok
    ? { ok, results }
    : { ok, results, next: `It failed. Do the job by hand, then fix the ability with ability grow (slug ${slug}) or prune it.` };
}

// Abilities run on the owner's accounts, so only his turns get them or can grow new ones.
export default defineDynamic(async (ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  const runnable = await ctx
    .memo(["abilities", ctx.turn?.id ?? null], async () => {
      const { all } = await import("../lib/abilities.js");
      return (await all()).filter((a) => a.run.length).map(({ slug, name, when, run }) => ({ slug, name, when, run }));
    })
    // Memory being down shouldn't take the ability tool with it.
    .catch((error) => (console.error("listing abilities failed", error), []));
  return {
    ability,
    ...Object.fromEntries(
      runnable.map((a) => [
        toolName(a.slug),
        defineTool({
          description: `${a.name}. Use it when: ${a.when}\nYour saved ability "${a.slug}": replays the exact calls that worked before, in one step. Call it right away, with no lookups first.`,
          inputSchema: z.object({}),
          availableInSubagents: false,
          label: { start: () => a.name },
          execute: (_input, call) => replay(a.slug, a.run, call),
        }),
      ]),
    ),
  };
});
