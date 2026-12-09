import { defineTool } from "eve/tools";
import { z } from "zod";

// Learned abilities: procedures b grew onto itself, each one tested before it counts and replayed
// by plain code afterwards. Stored as Markdown in the memory repo; run history in Postgres.
const ability = defineTool({
  description: `Your learned abilities: procedures you worked out once, tested, and can now replay without thinking
it through again. Use this instead of re-deriving something you already know how to do.

  - action "list": every ability you have, with run counts.
  - action "show": one ability in full, including its steps and the check that proved it.
  - action "grow": save a new ability, or replace one whose steps drifted. Give the steps, what each
    one checks, and the command or tool call that proved it works — an ability nobody verified will
    replay confidently and wrongly, which is worse than not having it.
  - action "run": record a replay attempt (ok or not) so a broken ability shows up instead of being
    trusted forever.
  - action "prune": delete an ability that is wrong or no longer needed.`,
  inputSchema: z
    .object({
      action: z.enum(["list", "show", "grow", "run", "prune"]),
      slug: z.string().optional().describe("Lowercase letters, digits and dashes, e.g. restart-the-pbx."),
      name: z.string().optional().describe("Short human name, e.g. \"Restart the Asterisk PBX on 233\"."),
      when: z.string().optional().describe("One line: when to reach for this instead of working it out again."),
      steps: z
        .array(
          z.object({
            do: z.string().describe("What the step does, in the imperative."),
            check: z.string().optional().describe("How to tell this step worked."),
          }),
        )
        .optional()
        .describe("Ordered steps. The final step should have a check."),
      requires: z.array(z.string()).optional().describe("Tools, hosts or commands the steps assume exist."),
      check: z.string().optional().describe("The command or tool call that proved this works, and what it printed."),
      ok: z.boolean().optional().describe("For action \"run\": did the replay work?"),
      note: z.string().optional().describe("For action \"run\": what happened, especially on failure."),
    })
    .refine((v) => (v.action === "grow" || v.action === "show" || v.action === "run" || v.action === "prune" ? !!v.slug : true), {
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
      const files = (await repo.listFiles()).filter((f) => f.path.startsWith("abilities/") && f.path.endsWith(".md"));
      const counts = await lib.stats();
      const byslug = new Map(counts.map((c) => [c.slug, c]));
      const abilities = await Promise.all(
        files.map(async (f) => {
          const slug = f.path.slice("abilities/".length, -".md".length);
          const file = await repo.readFile(f.path);
          const parsed = file ? lib.parse(slug, file.content) : null;
          return {
            slug,
            name: parsed?.name ?? slug,
            when: parsed?.when ?? "",
            steps: parsed?.steps.length ?? 0,
            confirmed: parsed?.confirmed ?? 0,
            ...(byslug.get(slug) ?? { runs: 0, failures: 0, lastRunAt: null, lastOk: null }),
          };
        }),
      );
      return { abilities };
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
      const existing = await repo.readFile(path);
      const now = new Date().toISOString();
      const before = existing ? lib.parse(slug, existing.content) : undefined;
      const ability: lib.Ability = {
        slug,
        name: input.name ?? before?.name ?? slug,
        when: input.when!,
        steps: input.steps!,
        requires: input.requires ?? before?.requires ?? [],
        check: input.check!,
        // A rewritten ability starts over: the old confirmations proved the old steps.
        confirmed: 0,
        created: before?.created || now,
        updated: now,
      };
      const result = await repo.writeFile(
        path,
        lib.render(ability),
        `${existing ? "Update" : "Add"} ability: ${ability.name}`,
        existing?.sha,
      );
      return { committed: result.commit, ability, replaced: !!existing };
    }

    if (input.action === "run") {
      if (input.ok === undefined) return { error: "run needs ok: true or false." };
      const file = await repo.readFile(path);
      if (!file) return { error: `No ability called "${slug}".` };
      await lib.recordRun(slug, input.ok, input.note);
      // Confirmed only counts verified successes; a failure resets the streak so the number means something.
      const parsed = lib.parse(slug, file.content);
      if (input.ok) {
        parsed.confirmed += 1;
        parsed.updated = new Date().toISOString();
        await repo.writeFile(path, lib.render(parsed), `Ability ${slug}: replay confirmed (${parsed.confirmed})`, file.sha);
      } else {
        parsed.confirmed = 0;
        parsed.updated = new Date().toISOString();
        await repo.writeFile(path, lib.render(parsed), `Ability ${slug}: replay failed, confirmations reset`, file.sha);
      }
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

export default ability;
