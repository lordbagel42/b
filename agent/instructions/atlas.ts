import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/turn-clock.js";

// Tells b what its atlas holds, in the owner's sessions only.
export default defineDynamic(async (ctx) => {
  if (ctx.session.auth.current?.attributes.role !== "owner") return null;
  const { runs, summary } = await import("../lib/atlas.js");
  const [rows, sources] = await Promise.all([summary(), runs()]);
  // Two SQL reads on every owner turn; the pre_model line's marks show what they cost.
  mark(ctx.session.id, ctx.turn?.id, "atlas");
  if (!sources.length) return null;
  const lines = sources.map((r) => {
    const kinds = rows
      .filter((k) => k.source === r.source)
      .map((k) => `${k.n} ${k.kind}`)
      .join(", ");
    return `- ${r.source}: ${kinds || "nothing yet"}${r.ok ? "" : ` (last refresh failed: ${r.error})`}`;
  });
  return defineInstructions({
    content: `# Atlas

You keep an atlas of everything you've found that your owner has, refreshed every 30 minutes. Use the atlas tool to search it or see what changed before asking your owner about their own infrastructure.

${lines.join("\n")}`,
  });
});
