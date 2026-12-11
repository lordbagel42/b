import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner";

const routine_history = defineTool({
  description:
    "Your routines as your owner described them: the words they used for the timing, the task or ability each runs, " +
    "where results post, and the last 5 runs (when, ok or not, the error). Each run's full reply is in your file storage at " +
    "routines/<display>/<execution id>.md. The schedule list tool has timing and state; " +
    'this has the rest. Pass a routine\'s display name, or "" for all.',
  inputSchema: z.object({ display: z.string() }),
  async execute({ display }) {
    const { overview } = await import("../lib/routines.js");
    return { routines: await overview(display.trim()) };
  },
});

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? routine_history : null));
