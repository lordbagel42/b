import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const answer = defineTool({
  description: "Return the public lookup result to the app. Anyone with the link can read it. If unavailable, say why in the result.",
  inputSchema: z.object({ result: z.string().trim().min(1).max(4000) }),
  availableInSubagents: false,
  async execute({ result }, ctx) {
    const { finishLookup } = await import("../lib/pages/pages.js");
    return { delivered: await finishLookup(ctx.session.auth.current!.principalId, result) };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.authenticator === "page-lookup" ? answer : null));
