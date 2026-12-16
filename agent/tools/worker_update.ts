import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const update = defineTool({
  description:
    "Update your job's progress card at a milestone or blocker. Write one short owner-facing sentence: a verified finding and what you're checking next. Omit private reasoning, credentials and raw logs.",
  inputSchema: z.object({ text: z.string().trim().min(1).max(280) }),
  availableInSubagents: false,
  async execute({ text }, ctx) {
    const { step } = await import("../lib/workers/worker-card.js");
    await step(ctx.session.id, ctx.callId, text, "update");
    return { recorded: true };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.via === "worker" ? update : null));
