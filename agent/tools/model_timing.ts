import { isScheduleAuth } from "eve/schedules";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { isOwner } from "../lib/owner.js";

const timing = defineTool({
  description:
    "Omit generationIds for 24h latency and failures. Owners see the dashboard; scheduled runs get aggregate phases by workload and the top interactive tools by cumulative time. Slack measures turn start to first useful reply including send. " +
    "Look up how fast your own model calls were, by AI Gateway generation ID (gen_…, the gen_ai.generation.id attribute " +
    "on a chat span in your Vercel traces). Returns time to first token, total generation time, token counts, cost, and " +
    "computed tokens per second. Records appear a few seconds after a call finishes.",
  inputSchema: z.object({
    generationIds: z.array(z.string().regex(/^gen_/)).min(1).max(25).optional(),
  }),
  async execute({ generationIds }, ctx) {
    if (!generationIds) {
      if (isScheduleAuth(ctx.session.auth.current)) {
        const { optimizerSummary } = await import("../lib/models/performance.js");
        return optimizerSummary();
      }
      if (!isOwner(ctx.session.auth.current)) return { error: "Owner only" };
      const { performanceSummary } = await import("../lib/models/performance.js");
      return performanceSummary();
    }
    const { getVercelOidcToken } = await import("@vercel/oidc");
    const token = await getVercelOidcToken();
    return Promise.all(
      generationIds.map(async (id) => {
        const response = await fetch(`https://ai-gateway.vercel.sh/v1/generation?id=${encodeURIComponent(id)}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: ctx.abortSignal,
        });
        if (!response.ok) return { id, error: `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}` };
        const g = (await response.json()).data;
        const outputTokens = g.tokens_completion + (g.native_tokens_reasoning ?? 0);
        const decodeMs = g.generation_time - g.latency;
        return {
          id,
          model: g.model,
          provider: g.provider_name,
          at: g.created_at,
          finishReason: g.finish_reason,
          timeToFirstTokenMs: g.latency,
          generationMs: g.generation_time,
          uncachedInputTokens: g.tokens_prompt,
          cachedInputTokens: g.native_tokens_cached,
          completionTokens: g.tokens_completion,
          reasoningTokens: g.native_tokens_reasoning,
          // Decode speed after the first token, and the speed a person waiting on the whole call sees.
          tokensPerSecond: decodeMs > 0 ? Math.round((outputTokens / decodeMs) * 10000) / 10 : null,
          endToEndTokensPerSecond: g.generation_time > 0 ? Math.round((outputTokens / g.generation_time) * 10000) / 10 : null,
          costUsd: g.total_cost,
        };
      }),
    );
  },
});

// Schedules get aggregate measurements, never the owner's inspector.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  return caller && (isOwner(caller) || isScheduleAuth(caller)) ? timing : null;
});
