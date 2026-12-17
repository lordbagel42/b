import { isScheduleAuth } from "eve/schedules";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const checkpoint = defineTool({
  description:
    "Advance the dream cursor to the end of the processed report, only after all note writes succeed. Pass the run returned by dream.",
  inputSchema: z.object({ run: z.string().min(1) }),
  async execute({ run }) {
    const { applyDream } = await import("../lib/memory/dream-progress.js");
    return applyDream(run);
  },
});

export default defineDynamic((ctx) => (isScheduleAuth(ctx.session.auth.current) ? checkpoint : null));
