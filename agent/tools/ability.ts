import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";
import type { Ability, AbilityCall, AbilityParam } from "../lib/abilities/abilities.js";
import { mcpServers, type McpServerName } from "../lib/mcp-servers.js";
import { isOwner } from "../lib/owner.js";

// Learned abilities: procedures b grew onto itself, stored as Markdown in the memory repo with run
// history in Postgres. An ability that saved the exact MCP calls that did the job also becomes its
// own tool, do_<slug>, which replays those calls in one step: "turn on the lights" is one tool call
// instead of a note search, a tool search, and a guess at the arguments. Parameters fill {{slots}}
// in the saved calls, so one ability covers on and off, or any brightness.

// home_assistant is b's own tool, not a connection: its service action is one direct request to Home
// Assistant, so it is saved and replayed like an MCP call, and faster than the MCP server's intents.
const SERVERS = [...(Object.keys(mcpServers) as McpServerName[]), "home_assistant"];

const paramSchema = z.object({
  name: z.string().regex(/^\w+$/),
  type: z.enum(["string", "number", "boolean"]),
  enum: z.array(z.string()).describe('For strings, the only values allowed, such as ["On", "Off"]; [] for any.'),
  description: z.string(),
});

const ability = defineTool({
  description: `Your learned abilities: procedures you worked out once and can now repeat without thinking
it through again. An ability with saved calls is also its own tool, do_<slug>, that replays them in one step;
call that directly when the request matches. New ones are learned on their own after you do something with
a connection, and a command your owner repeats word for word runs one without you, so check the list before
growing a duplicate.

  - action "list": every ability you have, with run counts and whether it's retired.
  - action "show": one ability in full, including its saved calls, parameters, and the check that proved it.
  - action "inspect" in the owner's Slack DM: show plus shortcuts, recent runs, why they ran and corrections.
    For explicit owner requests only, pass revision from inspect to "disable" the ability, or include the
    shortcut token to "stop" just that shortcut, "rename" it with replacement words, or "undo" a correction.
    Never invent a token, repeat a stale change, or share history outside that DM.
  - action "grow": save a new ability, or replace one that's wrong. Give the steps, what each one checks,
    and the call that proved it works. When the whole job is one or more MCP calls (such as executor's
    \`call\` with an exact path and input, or a home-assistant tool), put them in \`run\`, copied exactly from
    the calls that worked, so it becomes a do_ tool. Put {{name}} where a value changes between uses (On/Off
    in a tool name, a brightness) and declare it in \`params\`. When your owner corrects what an ability did
    ("no, only the strip"), grow it again with the fix, or prune it. Growing a retired one brings it back.
  - action "run": record a by-hand replay of an ability without saved calls (ok or not), so a broken one
    shows up instead of being trusted. do_ tools record their own runs; two failures in a row retire one.
  - action "prune": delete an ability that is wrong or no longer needed.`,
  inputSchema: z
    .object({
      action: z.enum(["list", "show", "grow", "run", "prune", "inspect", "disable", "stop", "rename", "undo"]),
      revision: z.string().optional(),
      token: z.string().optional(),
      replacement: z.string().max(200).optional(),
      slug: z.string().optional().describe("Lowercase letters, digits and dashes, e.g. strip-light."),
      name: z.string().optional().describe('Short human name, e.g. "Switch the strip light in raygen\'s room".'),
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
            server: z.string().describe(`The connection: ${SERVERS.join(", ")}.`),
            tool: z
              .string()
              .describe(
                'The MCP tool name without the connection prefix, such as call. For home_assistant, "service" with input {target, data}.',
              ),
            input: z.record(z.string(), z.unknown()).describe("The exact arguments that worked, with {{param}} slots."),
          }),
        )
        .optional()
        .describe("For grow: MCP calls that do the whole job, replayed in order by do_<slug>."),
      params: z.array(paramSchema).optional().describe("For grow: the values do_<slug> takes, filled into {{name}} slots in run."),
      reply: z.string().optional().describe('For grow: what to say after it works, with {{param}} slots, such as "Lights {{state}}."'),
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
  label: {
    start: ({ action, name, slug }) =>
      `${action === "list" ? "Checking" : action === "grow" ? "Saving" : action === "run" ? "Recording" : action === "prune" ? "Removing" : "Reading"} ${name ?? slug ?? ""}`.trim(),
  },
  async execute(input, ctx) {
    const lib = await import("../lib/abilities/abilities.js");
    const repo = await import("../lib/memory/memory-repo.js");

    if (input.action === "list") {
      const [abilities, counts] = await Promise.all([lib.all(), lib.stats()]);
      const byslug = new Map(counts.map((c) => [c.slug, c]));
      return {
        abilities: abilities.map((a) => ({
          slug: a.slug,
          name: a.name,
          when: a.when,
          steps: a.steps.length,
          tool: a.run.length && !a.retired ? toolName(a.slug) : null,
          params: a.params.map((p) => p.name),
          retired: a.retired || undefined,
          confirmed: a.confirmed,
          ...(byslug.get(a.slug) ?? { runs: 0, failures: 0, lastRunAt: null, lastOk: null }),
        })),
      };
    }

    const slug = input.slug!;
    const path = lib.path(slug);

    if (
      input.action === "inspect" ||
      input.action === "disable" ||
      input.action === "stop" ||
      input.action === "rename" ||
      input.action === "undo"
    ) {
      const caller = ctx.session.auth.current;
      const channel = (ctx.channel?.metadata as { channelId?: string } | undefined)?.channelId;
      if (!isOwner(caller) || caller?.authenticator !== "slack" || caller.attributes.via || !channel?.startsWith("D")) {
        return { error: "Inspect and change shortcuts only in the owner's Slack DM." };
      }
      if (input.action === "inspect") return (await lib.inspect(slug)) ?? { error: "No such ability." };
      return { message: await lib.control(slug, input.revision ?? "", input.action, input.token, input.replacement) };
    }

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
      const declared = new Set((input.params ?? []).map((p) => p.name));
      const slots = [...JSON.stringify(input.run ?? []).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
      const undeclared = slots.find((name) => !declared.has(name));
      if (undeclared) return { error: `run uses {{${undeclared}}}, but params doesn't declare it.` };
      return lib.grow({
        ...input,
        slug,
        when: input.when!,
        steps: input.steps!,
        check: input.check!,
        run: input.run as AbilityCall[] | undefined,
        // New calls by hand replace the examples they were checked against; b vouches with `check`.
        examples: input.run ? [] : undefined,
      });
    }

    if (input.action === "run") {
      if (input.ok === undefined) return { error: "run needs ok: true or false." };
      const file = await repo.readFile(path);
      if (!file) return { error: `No ability called "${slug}".` };
      const { retired } = await lib.recordRun(slug, input.ok, input.note);
      if (retired) return { recorded: input.ok, retired: true };
      // Confirmed only counts verified successes; a failure resets the streak so the number means something.
      const parsed = lib.parse(slug, (await repo.readFile(path))?.content ?? file.content);
      parsed.confirmed = input.ok ? parsed.confirmed + 1 : 0;
      parsed.updated = new Date().toISOString();
      const message = input.ok
        ? `Ability ${slug}: replay confirmed (${parsed.confirmed})`
        : `Ability ${slug}: replay failed, confirmations reset`;
      await repo.writeFile(path, lib.render(parsed), message, (await repo.readFile(path))?.sha);
      const [history] = await lib.stats(slug);
      return { recorded: input.ok, ability: { slug, confirmed: parsed.confirmed }, runs: history ?? null };
    }

    // prune
    const file = await repo.readFile(path);
    if (!file) return { error: `No ability called "${slug}".` };
    const result = await repo.deleteFile(path, `Remove ability: ${slug}`);
    await lib.forgetPhrases(slug);
    return { removed: true, committed: result.commit };
  },
});

// Tool names stop at 64 characters; slugs can reach 63.
const toolName = (slug: string) => `do_${slug}`.slice(0, 64);

// An MCP result that reports failure. Executor answers isError: false with its own status and
// execution.ok, so those count too.
function failed(result: { isError?: unknown; structuredContent?: unknown }) {
  if (result.isError) return true;
  const s = result.structuredContent as { status?: string; execution?: { ok?: boolean } } | undefined;
  return (s?.status !== undefined && s.status !== "completed") || s?.execution?.ok === false;
}

const brief = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text;
};

type CallResult = { isError?: unknown; structuredContent?: unknown; content?: unknown };

async function send(call: AbilityCall, ctx: ToolContext): Promise<CallResult> {
  if (call.server === "home_assistant") return sendService(call, ctx);
  const { callMcpTool } = await import("../lib/mcp-servers.js");
  return callMcpTool(call.server as McpServerName, ctx, call.tool, call.input);
}

// One Home Assistant action over REST, like the home_assistant tool's service action. Webhook events
// and texts can be forged, so they don't get to change the house this way either.
async function sendService(call: AbilityCall, ctx: ToolContext): Promise<CallResult> {
  const via = String(ctx.session.auth.current?.attributes.via ?? "");
  if (via === "events" || via === "sms") return { isError: true, content: "A webhook event or a text can't change the house." };
  const { target, data } = call.input as { target?: string; data?: Record<string, unknown> };
  const [domain, service] = String(target).split(".");
  if (call.tool !== "service" || !domain || !service) return { isError: true, content: `Not a Home Assistant action: ${target}` };
  const { rest } = await import("../lib/atlas/home-assistant.js");
  try {
    const changed = await rest<{ entity_id: string; state: string }[]>(`/api/services/${domain}/${service}`, {
      body: data ?? {},
      signal: ctx.abortSignal,
    });
    return { structuredContent: { changed: changed.map((s) => ({ entity_id: s.entity_id, state: s.state })) } };
  } catch (error) {
    // Home Assistant answered with an error: nothing ran. A network failure stays a thrown error.
    if (String((error as Error).message).startsWith("Home Assistant /")) return { isError: true, content: (error as Error).message };
    throw error;
  }
}

async function replay(listed: Ability, args: Record<string, unknown>, ctx: ToolContext) {
  const lib = await import("../lib/abilities/abilities.js");
  // The model chose the listed definition and supplied arguments for its schema.
  // Neither the cached calls nor a replacement are safe if that definition changed.
  const { readFile } = await import("../lib/memory/memory-repo.js");
  const file = await readFile(lib.path(listed.slug), ctx.abortSignal).catch(() => null);
  const a = file && lib.parse(listed.slug, file.content);
  if (!a || lib.canonical(a) !== lib.canonical(listed)) {
    return { ok: false, slug: listed.slug, next: "The ability changed or couldn't be verified. Do the job by hand." };
  }
  if (a.retired || !a.run.length)
    return { ok: false, slug: a.slug, next: `${a.slug} has no calls to replay any more. Do the job by hand.` };
  const calls = lib.fill(a.run, args);
  const reply = lib.fill(a.reply, args) || undefined;
  // Evals check that b picks the ability, without touching their house.
  if (ctx.session.auth.current?.attributes.via === "eval") return { ok: true, dryRun: true, slug: a.slug, args, calls, reply };
  const results: { call: string; ok: boolean; result: string }[] = [];
  for (const call of calls) {
    let sent = call;
    let result: CallResult | null = null;
    const shortcut = lib.direct(call);
    if (shortcut) {
      // No token yet, or Home Assistant refused: Executor's way still works.
      result = await send(shortcut, ctx).catch(() => null);
      if (result && !failed(result)) sent = shortcut;
      else result = null;
    }
    try {
      result ??= await send(call, ctx);
    } catch {
      results.push({ call: `${call.server}__${call.tool}`, ok: false, result: "Connection failed. Outcome unknown." });
      break;
    }
    const ok = !failed(result);
    results.push({ call: `${sent.server}__${sent.tool}`, ok, result: brief(result.structuredContent ?? result.content) });
    if (!ok) break;
  }
  const ok = results.length === calls.length && results.every((r) => r.ok);
  const recorded = await lib
    .recordRun(a.slug, ok, ok ? undefined : results.at(-1)?.result, undefined, {
      args,
      calls: results.map((r) => r.call),
      revision: file!.sha,
      reason: ctx.session.auth.current?.attributes.via === "routine" ? "Scheduled routine" : `Saved for: ${a.when.slice(0, 180)}`,
    })
    .catch((error) => {
      console.error("recording an ability run failed", error);
      return { retired: false };
    });
  if (ok) return { ok, slug: a.slug, args, results, reply, revision: file!.sha };
  return {
    ok,
    slug: a.slug,
    args,
    results,
    next:
      results.at(-1)?.result === "Connection failed. Outcome unknown."
        ? "Check what actually happened before retrying. Do not repeat a potentially completed action."
        : recorded.retired
          ? `It failed twice in a row, so it's retired. Do the job by hand, then grow ${a.slug} again with calls that work.`
          : `It failed. Do the job by hand, then fix the ability with ability grow (slug ${a.slug}) or prune it.`,
  };
}

function inputOf(params: AbilityParam[]) {
  return z.object(
    Object.fromEntries(
      params.map((p) => {
        const base =
          p.type === "number"
            ? z.number()
            : p.type === "boolean"
              ? z.boolean()
              : p.enum.length
                ? z.enum(p.enum as [string, ...string[]])
                : z.string();
        return [p.name, base.describe(p.description)];
      }),
    ),
  );
}

// Abilities run on the owner's accounts, so only their turns get them or can grow new ones.
export default defineDynamic(async (ctx) => {
  if (!isOwner(ctx.session.auth.current)) return null;
  const runnable = await ctx
    .memo(["abilities", ctx.turn?.id ?? null], async () => {
      const { all } = await import("../lib/abilities/abilities.js");
      return (await all()).filter((a) => a.run.length && !a.retired);
    })
    // Memory being down shouldn't take the ability tool with it.
    .catch((error) => (console.error("listing abilities failed", error), [] as Ability[]));
  return {
    ability,
    ...Object.fromEntries(
      runnable.map((a) => [
        toolName(a.slug),
        defineTool({
          description: `${a.name}. Use it when: ${a.when}\nYour saved ability "${a.slug}": replays the exact calls that worked before, in one step. Call it right away, with no lookups first.`,
          inputSchema: inputOf(a.params),
          availableInSubagents: false,
          label: { start: () => a.name },
          execute: (args, call) => replay(a, args as Record<string, unknown>, call),
        }),
      ]),
    ),
  };
});
