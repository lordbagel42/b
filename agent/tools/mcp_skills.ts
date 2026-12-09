import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { mcpServers, type McpServerName } from "../lib/mcp-servers";

// MCP servers can publish skills (the io.modelcontextprotocol/skills extension, SEP-2640):
// workflow guides for their tools, read as skill:// resources. eve's connections only load
// tools, so b reads skills here, over the same URL and sign-in its connection uses.
const mcp_skills = defineTool({
  description:
    "Read the skills an MCP server you're connected to publishes: its own guides to using its tools well. " +
    "Give an empty `skill` to list them, then load one by name. Load the relevant skill before non-trivial work " +
    "with a server that has them, especially Executor. A loaded skill lists its supporting files; read one by " +
    "passing its path as `file`.",
  inputSchema: z.object({
    server: z.enum(Object.keys(mcpServers) as [McpServerName, ...McpServerName[]]).describe("The connection's name."),
    skill: z.string().describe('The skill\'s name or skill:// URI, or "" to list the server\'s skills.'),
    file: z.string().describe('A supporting file\'s path inside the skill, such as "references/api.md", or "" for its SKILL.md.'),
  }),
  availableInSubagents: false,
  label: { start: ({ server, skill }) => (skill ? `Reading ${server}'s ${skill} skill` : `Listing ${server}'s skills`) },
  async execute({ server, skill, file }, ctx) {
    const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
    const { SKILLS_EXTENSION_ID, SkillsClient } = await import("@modelcontextprotocol/client/ext/skills");
    const config: { url: string; auth: (typeof mcpServers)[McpServerName]["auth"]; protocolVersionDiscovery?: boolean } =
      mcpServers[server];
    const { url, auth } = config;
    // authKey keeps Atom's and Observe's static tokens apart in eve's token cache.
    const authOptions = { connection: { url }, authKey: server };
    const { token } = await ctx.getToken(auth, authOptions);
    const client = new Client(
      { name: "b", version: "1.0.0" },
      {
        capabilities: { extensions: { [SKILLS_EXTENSION_ID]: {} } },
        versionNegotiation: { mode: config.protocolVersionDiscovery === false ? "legacy" : "auto" },
      },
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
      const skills = new SkillsClient(client, { skipInvalid: true });
      if (!skills.supported) return { error: `${server} doesn't publish any skills.` };
      const { skills: entries } = await skills.list({}, { signal: ctx.abortSignal });
      const listed = entries.map((entry) => ({
        name: String(entry.frontmatter.name),
        description: String(entry.frontmatter.description),
        uri: entry.uri,
      }));
      if (!skill) return { skills: listed };

      const entry =
        entries.find((e) => e.uri === skill || e.frontmatter.name === skill) ??
        (skill.includes("://") ? (await skills.get(skill, { signal: ctx.abortSignal })).skill : undefined);
      if (!entry) return { error: `${server} has no skill named ${skill}.`, skills: listed };

      const read = await skills.read(entry, file || undefined, { signal: ctx.abortSignal });
      const root = entry.uri.slice(0, -"SKILL.md".length);
      return {
        skill: String(entry.frontmatter.name),
        file: file || "SKILL.md",
        content: read.body ?? read.text ?? `(binary file, ${read.mimeType ?? "unknown type"}, ${read.bytes.byteLength} bytes)`,
        // Supporting files, read with `file`. "dynamic" skills generate files on request.
        ...(file
          ? {}
          : {
              files:
                entry.resources === "dynamic"
                  ? "dynamic"
                  : entry.resources.map((r) => r.uri.slice(root.length)).filter((path) => path !== "SKILL.md"),
            }),
      };
    } finally {
      await client.close().catch(() => {});
    }
  },
});

// The servers hold the owner's accounts, so only the owner's turns get it, like the connections.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? mcp_skills : null));
