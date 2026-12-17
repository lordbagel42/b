import { connect } from "@vercel/connect/eve";

// Where b's MCP connections live and how they sign in, shared by agent/connections/ and the
// mcp_skills tool, which reads the skills these servers publish over the same sign-in.
// One Vercel Connect grant for the owner, whichever app they're talking from. Connect keys grants by
// subject, and each app gives the owner a different principal (Slack ID, WhatsApp number, iMessage
// handle), so they had to sign in to Executor again on every app, which felt like every few hours.
// These connections are owner-only (see agent/connections/), so whoever reaches them is the owner;
// the subject is their Slack identity, which already holds the existing grants.
export const ownerSubject = () => ({ type: "user" as const, id: process.env.B_OWNER_SLACK_ID ?? "", issuer: "slack" });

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
  // Amp's Puck (ampcode.com/mcp): talk to Puck, start and steer the owner's Amp agents, list orbs.
  // OAuth only, through Vercel Connect's CIMD client (connector ampcode.com/amp).
  amp: { url: "https://ampcode.com/mcp", auth: connect({ connector: "ampcode.com/amp", createSubject: ownerSubject }) },
  executor: { url: "https://mcp.executor.sh/mcp", auth: connect({ connector: "mcp.executor.sh/b-executor", createSubject: ownerSubject }) },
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
        const { connectionToken } = await import("./atlas/credentials.js");
        return connectionToken("HOME_ASSISTANT_TOKEN", HOME_ASSISTANT_MCP);
      },
    },
  },
  vercel: {
    url: "https://mcp.vercel.com",
    auth: connect({
      connector: "vercel/b-vercel",
      createSubject: ownerSubject,
      instructions: "Authorize Vercel in your browser. Pick the raygen team and grant access to all projects with full permissions.",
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
  const { url, auth } = mcpServers[server];
  // authKey keeps Atom's and Observe's static tokens apart in eve's token cache.
  const authOptions = { connection: { url }, authKey: server };
  const { token } = await ctx.getToken(auth, authOptions);
  return connectWith(server, token, use, capabilities, ctx.abortSignal, (error) => {
    // A rejected sign-in asks the owner to sign in again; a rejected env token can't be fixed that way.
    if (/\b401\b|unauthorized/i.test(String(error)) && "startAuthorization" in auth) ctx.requireAuth(auth, authOptions);
  });
}

// Connected clients kept between ability replays on a warm instance. Connecting is two round trips
// (initialize, then initialized) before the call itself, so a replayed "turn off the lights" through
// Home Assistant's MCP server took about 240 ms instead of 100.
const IDLE_MS = 4 * 60_000;
const kept = new Map<McpServerName, { token: string; client: Promise<Client>; used: number }>();

/** Calls one tool on a kept connection, opening it on first use or when its token changed. */
export async function callMcpTool(server: McpServerName, ctx: ToolCtx, name: string, args: Record<string, unknown>) {
  const { url, auth } = mcpServers[server];
  const { token } = await ctx.getToken(auth, { connection: { url }, authKey: server });
  const open = () => {
    const client = (async () => {
      const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
      const config: { url: string; protocolVersionDiscovery?: boolean } = mcpServers[server];
      const c = new Client(
        { name: "b", version: "1.0.0" },
        { versionNegotiation: { mode: config.protocolVersionDiscovery === false ? "legacy" : "auto" } },
      );
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return c;
    })();
    const entry = { token, client, used: Date.now() };
    kept.set(server, entry);
    client.catch(() => kept.get(server) === entry && kept.delete(server));
    return entry;
  };
  const drop = (entry: { client: Promise<Client> }) => {
    if (kept.get(server) === entry) kept.delete(server);
    void entry.client.then((c) => c.close()).catch(() => {});
  };
  let entry = kept.get(server);
  if (entry && (entry.token !== token || Date.now() - entry.used > IDLE_MS)) {
    drop(entry);
    entry = undefined;
  }
  const reused = !!entry;
  entry ??= open();
  entry.used = Date.now();
  const connected = async (e: { client: Promise<Client> }) => {
    try {
      return await e.client;
    } catch (error) {
      // As in withMcpClient: a rejected sign-in asks the owner to sign in again.
      if (/\b401\b|unauthorized/i.test(String(error)) && "startAuthorization" in auth)
        ctx.requireAuth(auth, { connection: { url }, authKey: server });
      throw error;
    }
  };
  const client = await connected(entry);
  try {
    return await client.callTool({ name, arguments: args }, { signal: ctx.abortSignal });
  } catch (error) {
    drop(entry);
    // A server that forgot the session answers 404 before running anything (MCP spec), so one retry
    // on a fresh connection is safe. Anything else may have run; the caller reports it as unknown.
    if (reused && /\b404\b/.test(String(error)))
      return (await connected(open())).callTool({ name, arguments: args }, { signal: ctx.abortSignal });
    throw error;
  }
}

/**
 * Opens a client outside a turn, such as from a schedule, with the grant b holds for its owner. It never
 * starts a sign-in: a server the owner hasn't signed in to yet just fails.
 */
export async function withOwnerMcpClient<T>(server: McpServerName, use: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const { url, auth } = mcpServers[server];
  const { ownerSlackId } = await import("./owner.js");
  const getToken = auth.getToken as (input: { principal: unknown; connection: { url: string } }) => Promise<{ token: string }>;
  // The principal as eve hands it to getToken: app connectors get { type: "app" }, user ones the owner.
  const principal =
    "principalType" in auth && auth.principalType === "app" ? { type: "app" } : { type: "user", id: ownerSlackId, issuer: "slack" };
  const { token } = await getToken({ principal, connection: { url } });
  return connectWith(server, token, use, {}, signal);
}

async function connectWith<T>(
  server: McpServerName,
  token: string,
  use: (client: Client) => Promise<T>,
  capabilities: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onConnectError?: (error: unknown) => void,
): Promise<T> {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const config: { url: string; protocolVersionDiscovery?: boolean } = mcpServers[server];
  const client = new Client(
    { name: "b", version: "1.0.0" },
    { capabilities, versionNegotiation: { mode: config.protocolVersionDiscovery === false ? "legacy" : "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  try {
    try {
      await client.connect(transport, { signal });
    } catch (error) {
      onConnectError?.(error);
      throw error;
    }
    return await use(client);
  } finally {
    await client.close().catch(() => {});
  }
}
