import type { Found } from "../atlas.js";
import type { McpServerName } from "../../mcp-servers.js";

/** Every tool one of b's MCP connections offers, so b can find what it can already do before building anything. */
export async function collectTools(server: McpServerName): Promise<Found[]> {
  const { withOwnerMcpClient } = await import("../../mcp-servers.js");
  return withOwnerMcpClient(
    server,
    async (client) => {
      const found: Found[] = [];
      for (let cursor: string | undefined; ;) {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const t of page.tools) {
          const data = {
            server,
            description: t.description?.slice(0, 400),
            readOnly: t.annotations?.readOnlyHint,
            destructive: t.annotations?.destructiveHint,
            inputs: Object.keys((t.inputSchema as { properties?: object })?.properties ?? {}),
          };
          found.push({ key: t.name, kind: "mcp-tool", name: `${server}__${t.name}`, data });
        }
        cursor = page.nextCursor;
        if (!cursor) return found;
      }
    },
    AbortSignal.timeout(60_000),
  );
}

type ExecutorApp = {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  requirements?: { accounts?: Record<string, { definition?: { name?: string; hosts?: string[] } }> };
};

/** The apps in the owner's Executor: each is a set of tools, an account, and the hosts it talks to. */
export async function collectExecutorApps(): Promise<Found[]> {
  const { withOwnerMcpClient } = await import("../../mcp-servers.js");
  const apps = await withOwnerMcpClient(
    "executor",
    async (client) => {
      const res = await client.callTool({ name: "call", arguments: { calls: [{ path: "tools.executor.appManagement.list", input: {} }] } });
      const body = (res.structuredContent ??
        JSON.parse((res.content as { type: string; text?: string }[]).find((c) => c.type === "text")?.text ?? "{}")) as {
        execution?: {
          ok: boolean;
          value?: { ok: boolean; value?: ExecutorApp[]; error?: { message?: string } }[];
          error?: { message?: string };
        };
      };
      const result = body.execution?.value?.[0];
      if (!body.execution?.ok || !result?.ok)
        throw new Error(`Executor apps: ${result?.error?.message ?? body.execution?.error?.message ?? "no result"}`);
      return result.value ?? [];
    },
    AbortSignal.timeout(60_000),
  );
  return apps.map((a) => {
    const accounts = Object.values(a.requirements?.accounts ?? {});
    const data = {
      accounts: accounts.map((r) => r.definition?.name).filter(Boolean),
      hosts: [...new Set(accounts.flatMap((r) => r.definition?.hosts ?? []))],
      createdAt: a.createdAt,
    };
    return { key: a.id, kind: "executor-app", name: a.name, locator: `tools.${a.slug}`, data };
  });
}

/** The credentials b holds: names, what they're for, and where they may go. Never their values. */
export async function collectCredentials(): Promise<Found[]> {
  const { listCredentials } = await import("../credentials.js");
  return (await listCredentials()).map((c) => {
    const data = { description: c.description, hosts: c.hosts, noApproval: c.noApproval || undefined };
    return { key: c.name, kind: "credential", name: c.name, locator: c.hosts[0], data };
  });
}
