import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "List the pages you published with publish_page in this conversation, or close one so its buttons stop working.",
  inputSchema: z.object({
    action: z.enum(["list", "close"]),
    pageId: z.string().describe("The page to close. Pass \"\" when listing."),
  }),
  availableInSubagents: false,
  async execute({ action, pageId }, ctx) {
    const pages = await import("../lib/pages.js");
    if (action === "close") {
      return (await pages.closePage(pageId, ctx.session.id)) ? { closed: pageId } : { error: `No open page ${pageId} in this conversation.` };
    }
    return {
      pages: (await pages.listPages(ctx.session.id)).map((p) => ({ id: p.id, title: p.title, open: pages.isOpen(p), expiresAt: p.expiresAt })),
    };
  },
});
