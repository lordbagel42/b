import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const screen_reset = defineTool({
  description: `Put the owner's Inspiron wall display back on mission control immediately, clearing any canvas panel that screen_show put up. The panel would return to mission control by itself on TTL expiry anyway; use this to end it early.`,
  inputSchema: z.object({
    confirm: z.string().describe('Always "". Present only because every field must be given.'),
  }),
  availableInSubagents: false,
  label: { start: () => "Returning the wall display to mission control" },
  async execute() {
    const { resetScreen } = await import("../lib/satellites/screen.js");
    const result = await resetScreen();
    return {
      ok: result.ok,
      view: result.view ?? null,
      ...(result.error ? { error: result.error } : {}),
    };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? screen_reset : null));
