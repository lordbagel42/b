// MCP for the inbox: stateless Streamable HTTP at POST /mcp, one JSON-RPC message per request, answered as JSON.
// Every submitter token can search, read, and file reports; only reviewer tokens see review notes and can edit or review.
import { KINDS, PRODUCTS } from "./reports.ts";

export type Caller = { source: string; reviewer: boolean };
export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  reviewer?: boolean;
  run: (args: Record<string, unknown>, caller: Caller) => unknown;
};

/** A tool failure the agent can act on, returned as an isError result rather than a protocol error. */
export class ToolError extends Error {}

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const text = (description: string) => ({ type: "string", description });
const id = { type: "integer", description: "Report number, as in /r/17." };
export const reportFields = {
  product: { type: "string", enum: [...PRODUCTS] },
  kind: { type: "string", enum: [...KINDS] },
  title: text("8 to 120 characters: the problem, specific enough to search for."),
  summary: text("Why it matters, in a sentence or two."),
  steps: text("One step per line. Bugs and rough edges need at least two."),
  expected: text("What should happen."),
  actual: text("What happens, with exact errors or output."),
  environment: text("Versions and setup, such as Vercel CLI 69.2.0."),
  evidence: text("Optional logs or output. Never credentials."),
};
export const fieldSchema = { type: "object", properties: reportFields, additionalProperties: false };
export const idSchema = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
  type: "object",
  properties: { id, ...extra },
  required: ["id", ...required],
  additionalProperties: false,
});

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

/** Answers one JSON-RPC message, or returns null for a notification, which gets no reply. */
export function answer(message: Message, tools: Tool[], caller: Caller): object | null {
  if (message.id === undefined || message.id === null) return null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: text } });
  const visible = tools.filter((tool) => !tool.reviewer || caller.reviewer);

  switch (message.method) {
    case "initialize": {
      const asked = message.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === "string" && VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "vercel-feedback", version: "1.0.0" },
        instructions:
          "Raygen's inbox for feedback about Vercel's AI tools (fx, eve, AI SDK, AI Gateway, Token Pass, Vercel). " +
          "Search before filing so you don't add a duplicate. File only problems you reproduced, with exact commands, output, and versions. " +
          "Filed reports stay drafts until raygen reviews them; nothing reaches Vercel without raygen." +
          (caller.reviewer ? " Your token can also edit reports and record review decisions." : ""),
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: visible.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = visible.find((t) => t.name === message.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${String(message.params?.name)}`);
      const args = message.params?.arguments;
      try {
        const result = tool.run(args && typeof args === "object" ? (args as Record<string, unknown>) : {}, caller);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result });
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        return reply({ content: [{ type: "text", text: error.message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${String(message.method)}`);
  }
}
