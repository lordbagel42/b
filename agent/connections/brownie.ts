import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

// Brownie (indices.io) is purpose-built agentic web access: reading pages, searching, and comparing
// sites. My owner's standing instruction (2026-12-09) is to prefer it over my built-in browse, fetch
// and search for read-only public web work.
//
// It reaches b through a Vercel Connect connector rather than an Executor app, because Executor adds a
// hop that turns a two-second fetch into a slow round trip. The connector does the OAuth: the owner
// authorizes once in the browser, and b holds the grant from then on.
//
// Brownie cannot log in, change data, or reach private networks or local dev servers, so this needs no
// approval gate — the same reasoning as the Firecrawl connection.
export default defineMcpClientConnection({
  url: "https://mcp.brownie.sh/mcp",
  description: "Brownie: agentic web access for read-only public web tasks — reading pages, searching, and comparing sites.",
  instanceKey: "brownie",
  protocolVersionDiscovery: false,
  auth: connect({
    connector: "mcp.brownie.sh/brownie",
    instructions:
      "Authorize Brownie in your browser (brownie.sh, made by Indices). It only reads public web pages, and b uses it instead of its slower built-in browsing.",
  }),
  // Pages and search results can be long, so they go to a file rather than the model's context.
  toolCall: { toModelOutput: offloadContent() },
});
