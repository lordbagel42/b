import { defineAgent } from "eve";

// The dream's reader.
//
// This was pinned to subquadratic/subq-savant-1.4, the 4M-token long-context model, so a dream could
// read a whole day — or several, on a deep pass — in one request. It 503s on the AI Gateway as of
// 2026-12-10 (filed as r_30e45a1a0e: the catalog lists it, the provider reports 100% uptime, and no
// request ever reaches it), so the dreamer is on DeepSeek V4.1 Flash for now: 1M context, which still
// covers a routine pass in one shot.
//
// Two things stood in the way. The project's AI_GATEWAY_API_KEY is a Token Pass key, which only
// reaches Token Pass models, and Savant has none: through that key, every call fails with
// no_providers_available. And the subquadratic provider itself 503s most of the time. To go back,
// once a request to that model actually returns 200, call it on the project's OIDC token:
//   import { getVercelOidcToken } from "@vercel/oidc"; import { createGateway } from "ai";
//   const gateway = createGateway({ apiKey: () => getVercelOidcToken() });
//   model: defineDynamic(() => ({ model: gateway("subquadratic/subq-savant-1.4"), modelContextWindowTokens: 4_194_304 })) Verify with one real call first — the whole point of moving back is the larger window,
// and a switch that fails silently mid-dream is worse than the smaller window.
export default defineAgent({
  description: "Reads a long window of b's conversations and reports what belongs in long-term memory.",
  tool: false,
  model: "deepseek/deepseek-v4.1-flash",
});
