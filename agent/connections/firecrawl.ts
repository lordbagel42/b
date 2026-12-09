import { defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

// Firecrawl only reads the public web, so its tools run without asking. Scraped pages can be
// large, so long results go to a file instead of the model's context.
export default defineMcpClientConnection({
  url: "https://mcp.firecrawl.dev/v2/mcp",
  description: "Firecrawl: search the web and scrape, map, crawl, and extract content from web pages.",
  instanceKey: "firecrawl",
  auth: {
    getToken: async () => {
      const token = process.env.FIRECRAWL_API_KEY;
      if (!token) throw new Error("Firecrawl isn't configured (FIRECRAWL_API_KEY is missing).");
      return { token };
    },
  },
  toolCall: { toModelOutput: offloadContent() },
});
