import { connect } from "@vercel/connect/eve";

// Where b's MCP connections live and how they sign in, shared by agent/connections/ and the
// mcp_skills tool, which reads the skills these servers publish over the same sign-in.
const envToken = (name: string, service: string) => ({
  getToken: async () => {
    const token = process.env[name];
    if (!token) throw new Error(`${service} isn't configured (${name} is missing).`);
    return { token };
  },
});

export const mcpServers = {
  atom: {
    url: "https://atom.raygen.dev/mcp",
    auth: envToken("ATOM_API_TOKEN", "Atom"),
    protocolVersionDiscovery: false,
  },
  executor: { url: "https://mcp.executor.sh/mcp", auth: connect("mcp.executor.sh/b-executor") },
  github: {
    url: "https://api.githubcopilot.com/mcp/x/all",
    auth: connect({ connector: "github/cyclamen-island", principalType: "app" }),
  },
  observe: {
    url: "https://atom-observe-mcp--raygen.onamp.dev/mcp",
    auth: envToken("OBSERVE_MCP_TOKEN", "Observe"),
    protocolVersionDiscovery: false,
  },
  vercel: {
    url: "https://mcp.vercel.com",
    auth: connect({
      connector: "vercel/b-vercel",
      instructions:
        "Authorize Vercel in your browser. Pick the raygen team and grant access to the b project (and any others b should read).",
    }),
  },
};

export type McpServerName = keyof typeof mcpServers;
