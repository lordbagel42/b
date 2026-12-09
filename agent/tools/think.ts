import { defineTool } from "eve/tools";
import { z } from "zod";

// Calling this switches reasoning on for the rest of the turn (see agent.ts); it does nothing else.
export default defineTool({
  description:
    "Give yourself time to reason before answering. Call it first when a message needs careful thought: planning, " +
    "debugging, math, weighing tradeoffs, tricky questions, or anything a quick answer would likely get wrong. Your " +
    "next steps in this turn then reason before they answer. Don't call it for casual chat, greetings, or simple questions.",
  inputSchema: z.object({}),
  async execute() {
    return { ok: true, note: "Reasoning is on for the rest of this turn. Think it through, then answer." };
  },
});
