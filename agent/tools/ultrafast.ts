import { defineTool } from "eve/tools";
import { z } from "zod";

// Calling this switches the conversation's model (see agent.ts); it does nothing else. Available
// to anyone, because it only changes the model for the conversation that called it — and
// clocking spend down (off) is fine.
export default defineTool({
  description:
    "Switch this conversation to ultrafast replies (on) or back to DeepSeek (off). Ultrafast runs on " +
    "Fireworks and answers several times faster, and is the default for every conversation; off keeps DeepSeek " +
    "for the rest of the conversation. Call it only when the person you're talking to asks for faster or " +
    "ultrafast replies, or to go back to DeepSeek. It takes effect from your next step and lasts for this conversation.",
  inputSchema: z.object({ on: z.boolean() }),
  async execute({ on }) {
    return { ok: true, ultrafast: on };
  },
});
