import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const my_reports = defineTool({
  description:
    "List the bug reports and feature requests you filed with report_issue and where each stands: open, fixed (a draft PR is waiting for review), shipped (merged), wontfix (closed with a reason), needs-info, or duplicate. " +
    "Check it before filing so you don't report the same thing twice, and when someone asks about something you reported.",
  inputSchema: z.object({ id: z.string().optional().describe("Exact report ID, including older reports outside the latest 30.") }),
  async execute({ id }) {
    const { listReports } = await import("../lib/reports.js");
    return {
      reports: (await listReports(30, id)).map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        status: r.status,
        note: r.note ?? undefined,
        filed: r.createdAt.toISOString(),
        updated: r.updatedAt.toISOString(),
      })),
    };
  },
});

// Owner-only: report titles can mention their private things.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? my_reports : null));
