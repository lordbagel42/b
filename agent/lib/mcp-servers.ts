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

export const HOME_ASSISTANT_MCP = "https://homeassistant.bagelindustries.com/api/mcp";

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
  // Their Home Assistant's own MCP server, one hop instead of two through Executor's app (about 0.2 s
  // instead of 3.5). The long-lived token lives in b's credential store as HOME_ASSISTANT_TOKEN.
  "home-assistant": {
    url: HOME_ASSISTANT_MCP,
    auth: {
      getToken: async () => {
        const { connectionToken } = await import("./credentials.js");
        return connectionToken("HOME_ASSISTANT_TOKEN", HOME_ASSISTANT_MCP);
      },
    },
  },
  vercel: {
    url: "https://mcp.vercel.com",
    auth: connect({
      connector: "vercel/b-vercel",
      instructions:
        "Authorize Vercel in your browser. Pick the raygen team and grant access to all projects with full permissions.",
    }),
  },
};

export type McpServerName = keyof typeof mcpServers;

type ToolCtx = Pick<import("eve/tools").ToolContext, "getToken" | "requireAuth" | "abortSignal">;
type Client = InstanceType<typeof import("@modelcontextprotocol/client").Client>;

/** Opens an MCP client to one of b's servers with the connection's sign-in, runs `use`, and closes it. */
export async function withMcpClient<T>(
  server: McpServerName,
  ctx: ToolCtx,
  use: (client: Client) => Promise<T>,
  capabilities: Record<string, unknown> = {},
): Promise<T> {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const config: { url: string; auth: (typeof mcpServers)[McpServerName]["auth"]; protocolVersionDiscovery?: boolean } = mcpServers[server];
  const { url, auth } = config;
  // authKey keeps Atom's and Observe's static tokens apart in eve's token cache.
  const authOptions = { connection: { url }, authKey: server };
  const { token } = await ctx.getToken(auth, authOptions);
  const client = new Client(
    { name: "b", version: "1.0.0" },
    { capabilities, versionNegotiation: { mode: config.protocolVersionDiscovery === false ? "legacy" : "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    try {
      await client.connect(transport, { signal: ctx.abortSignal });
    } catch (error) {
      // A rejected sign-in asks the owner to sign in again; a rejected env token can't be fixed that way.
      if (/\b401\b|unauthorized/i.test(String(error)) && "startAuthorization" in auth) ctx.requireAuth(auth, authOptions);
      throw error;
    }
    return await use(client);
  } finally {
    await client.close().catch(() => {});
  }
}
