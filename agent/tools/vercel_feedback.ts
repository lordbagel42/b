import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

// raygen's Vercel feedback inbox on the toolbox Box (feedback/ in this repo). Reports land as drafts
// he reviews before any of them reach Vercel.
const URL_BASE = process.env.VERCEL_FEEDBACK_URL ?? "https://vercel-feedback--raygen.onamp.dev";

const vercel_feedback = defineTool({
  description:
    "Draft feedback for Vercel about fx, eve, the AI SDK, AI Gateway, Token Pass or the Vercel platform, for your owner to review and send. " +
    "Your owner promised Vercel feedback in exchange for Token Pass, so file whenever you hit a real bug, docs gap, rough edge or concrete idea in those tools, " +
    "including in your own runtime (eve, AI Gateway errors, model routing). Only file what someone else could reproduce from the report alone: " +
    "two or more concrete steps, the exact expected and actual result, versions and model IDs, and the error text or request ID as evidence. " +
    'Search first (action "search" with a few keywords) and skip anything already filed. Never include secrets, private messages or personal details. ' +
    "Filing only makes a draft; nothing reaches Vercel until your owner sends it. " +
    'When this tool or the inbox itself misbehaves (an error, a wrong rejection, a broken page), use action "report_bug" with the same fields ' +
    '(product, kind and environment may be ""); an Amp thread starts to fix it.',
  // All required: DeepSeek drops optional arguments. Pass "" for fields a search doesn't use.
  inputSchema: z.object({
    action: z.enum(["search", "file", "report_bug"]),
    product: z.enum(["fx", "eve", "ai-sdk", "ai-gateway", "token-pass", "vercel", ""]).describe('"" searches every product.'),
    kind: z.enum(["bug", "docs", "rough-edge", "idea", ""]),
    title: z
      .string()
      .describe("Search: keywords. File: one specific line, e.g. 'AI Gateway returns 500 for tool calls with empty arguments'."),
    summary: z.string().describe("What is wrong and why it matters, in one or two sentences."),
    steps: z.string().describe('Reproduction steps, one per line. A bug or rough edge needs at least two; an idea may pass "".'),
    expected: z.string().describe("What should happen (for an idea, what you'd want)."),
    actual: z.string().describe("What happens, with exact error text (for an idea, what happens today)."),
    environment: z.string().describe("Versions, model IDs, runtime, region: whatever someone needs to reproduce it."),
    evidence: z.string().describe('Error messages, request or trace IDs, links to code or docs. "" if none.'),
  }),
  async execute({ action, ...report }, ctx) {
    const headers = { authorization: `Bearer ${process.env.VERCEL_FEEDBACK_TOKEN}`, "content-type": "application/json" };
    const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(30_000)]);
    const response =
      action === "search"
        ? await fetch(`${URL_BASE}/api/reports?${new URLSearchParams({ q: report.title, product: report.product })}`, {
            headers,
            signal,
          })
        : await fetch(`${URL_BASE}/api/${action === "file" ? "reports" : "bugs"}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ...report, source_ref: `b session ${ctx.session.id}` }),
            signal,
          });
    const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    return response.ok ? body : { error: `Feedback inbox answered ${response.status}`, ...body };
  },
});

// Owner turns only (the owner, their coding agent, and events), and only once the token is configured.
export default defineDynamic((ctx) =>
  process.env.VERCEL_FEEDBACK_TOKEN && ctx.session.auth.current?.attributes.role === "owner" ? vercel_feedback : null,
);
