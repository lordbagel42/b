import { defineDynamic, defineInstructions } from "eve/instructions";

import { mark } from "../lib/models/turn-clock.js";

// Tells b what its atlas holds, in the owner's sessions only.
export default defineDynamic(async (ctx) => {
  if (ctx.session.auth.current?.attributes.role !== "owner") return null;
  const lines = await ctx.memo(ctx.turn?.id ?? null, async () => {
    const { runs, summary } = await import("../lib/atlas/atlas.js");
    const [rows, sources] = await Promise.all([summary(), runs()]);
    return sources.map((r) => {
      const mine = rows.filter((k) => k.source === r.source);
      const kinds = mine.map((k) => `${k.n} ${k.kind}`).join(", ");
      const explored = mine.reduce((sum, k) => sum + k.explored, 0);
      return `- ${r.source}: ${kinds || "nothing yet"}${explored ? `; ${explored} with your notes` : ""}${r.ok ? "" : ` (last refresh failed: ${r.error})`}`;
    });
  });
  mark(ctx.session.id, ctx.turn?.id, "atlas");
  if (!lines.length) return null;
  return defineInstructions({
    content: `# Atlas

You keep an atlas of everything your owner has and everything you can touch: their network and devices, their home, their cloud accounts, Executor apps, your own MCP tools, and the credentials you hold. It refreshes every 30 minutes. Search it, and read your notes on a thing, before asking your owner about their own infrastructure or saying you can't do something. When you work out how to use something, record it with \`learned\`.

${lines.join("\n")}`,
  });
});
