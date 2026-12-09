import { defineTool } from "eve/tools";
import { z } from "zod";

const ORIGIN = "https://emojis.raygen.dev";

type SearchResult = {
  name: string;
  shortcode: string;
  summary: string;
  match: string;
  score: number;
  confidence: number | null;
};

export default defineTool({
  description:
    "Find a Hack Club Slack emoji by name, shortcode, appearance, feeling, or meaning, using semoji (emojis.raygen.dev). " +
    "Use it whenever you want to use an emoji: describe the vibe instead of guessing a name, then put the returned shortcode " +
    "like :party-parrot: in your message. Public and read-only, no token needed.",
  inputSchema: z.object({
    q: z
      .string()
      .min(1)
      .max(300)
      .describe("Emoji name, shortcode, or a description of what you want (\"a feeling of impending doom\", \"dancing parrot\")."),
    mode: z
      .enum(["hybrid", "keyword", "semantic"])
      .default("hybrid")
      .describe("hybrid blends names and meaning with keyword fallback; keyword skips AI; semantic ranks by meaning only."),
    limit: z.number().int().min(1).max(50).default(6).describe("How many ranked results to return. Ignored when findOne is set."),
    findOne: z
      .boolean()
      .default(false)
      .describe("Return just the best single emoji name (one lookup) instead of a ranked list."),
  }),
  async execute({ q, mode, limit, findOne }, ctx) {
    const query = q.trim();
    if (!query) throw new Error("Describe the emoji you want in `q`.");

    const url = new URL(findOne ? "/v1/emoji" : "/v1/search", ORIGIN);
    url.searchParams.set("q", query);
    url.searchParams.set("mode", mode);
    if (!findOne) url.searchParams.set("limit", String(limit));

    const response = await fetch(url, {
      headers: { accept: findOne ? "text/plain" : "application/json" },
      signal: ctx.abortSignal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`semoji search failed: HTTP ${response.status}${body ? ` (${body.slice(0, 200)})` : ""}`);
    }

    if (findOne) {
      const name = (await response.text()).trim();
      if (!name) throw new Error("semoji found no matching emoji.");
      return { query, mode, emoji: name, shortcode: `:${name}:` };
    }

    const data = (await response.json()) as {
      results?: Partial<SearchResult>[];
      mode?: string;
      degraded?: string | null;
    };
    const results = (data.results ?? []).slice(0, limit).map((hit) => ({
      name: hit.name ?? "",
      shortcode: hit.shortcode ?? (hit.name ? `:${hit.name}:` : ""),
      summary: hit.summary ?? "",
      match: hit.match ?? "",
      confidence: hit.confidence ?? null,
    }));
    return {
      query,
      mode: data.mode ?? mode,
      degraded: data.degraded ?? null,
      results,
    };
  },
});
