import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: `Build a custom interactive Pages app and return its share link. Use for tasks like a planner or calculator. Use publish_shortlist for researched recommendations and publish_page for simple forms and picks.
Write a self-contained mobile-first HTML body with inline <style> and <script>. Include the data and real imagery up front. Use accessible controls, responsive layouts and working back, empty, loading and error states. No libraries, fetch, direct storage, navigation or form posts. HTTPS images and inline SVG work. Anyone with the link can use it. Never include or collect secrets.
The built-in window.b API returns promises: await b.load() gives this browser's saved JSON or null; await b.save(value) replaces it (64 KiB). await b.open(httpsUrl) offers a confirmed external link. await b.ask(actionId) requests a declared public lookup from you and returns plain text (render via textContent). Catch errors including cancellation. Keep all other interaction local. List or close via manage_pages.`,
  inputSchema: z.object({
    title: z.string().trim().min(1).max(120),
    html: z.string().trim().min(1).max(120_000),
    actions: z
      .array(
        z.object({
          id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
          request: z
            .string()
            .trim()
            .min(1)
            .max(400)
            .describe(
              "Fixed public research question shown for confirmation, e.g. find the best UK price for this exact model. No account access or side effects.",
            ),
        }),
      )
      .max(20)
      .describe("One per distinct lookup. Pass [] for local apps. Results are shared across visitors and reused for five minutes."),
    hours: z.number().int().min(1).max(720),
  }),
  availableInSubagents: false,
  label: { start: () => "Building an app" },
  async execute({ title, html, actions, hours }, ctx) {
    if (new Set(actions.map((a) => a.id)).size !== actions.length) return { error: "Action ids must be unique." };
    const { publishApp } = await import("../lib/pages/pages.js");
    return publishApp(ctx.session.id, ctx.session.auth.current, title, { type: "app", html, actions }, hours);
  },
});
