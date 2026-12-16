import { defineTool } from "eve/tools";
import { z } from "zod";

const url = z.url({ protocol: /^https$/ }).max(2048);
const label = z.string().trim().min(1).max(120);
const note = z.string().trim().min(1).max(500);

const item = z.object({
  brand: label.describe("Brand or neighborhood."),
  name: label.describe("Exact model and variant, or place and branch."),
  photos: z.array(url).max(6).describe("Direct images of this exact item, best first. [] if unavailable. Never substitute stock photos."),
  fit: note.describe("Why it ranks here for this person's criteria, including any unmet requirement."),
  features: z.array(label).min(1).max(8).describe("Comparable facts with units, or address, signature dishes and practical details."),
  offers: z
    .array(z.object({ url, price: z.string().trim().max(60) }))
    .min(1)
    .max(6)
    .describe("Direct retailer or venue links, best first. Include currency and condition or price range. Empty price if unknown."),
  sentiment: z.enum(["Very positive", "Positive", "Mixed", "Negative", "Limited evidence"]),
  summary: note.describe(
    "Synthesize the reviews. Separate editor tests from customer experiences and explain disagreements or thin evidence.",
  ),
  praise: note.describe("Specific strengths and who benefits."),
  caveat: note.describe("Recurring criticisms or an important uncertainty. Don't invent a complaint."),
  reviews: z
    .array(z.object({ url, finding: note, rating: z.string().trim().max(80) }))
    .max(8)
    .describe(
      "Sources actually read. Give each finding and the published score with its scale and review count where reported, else empty rating. [] if no reviews found.",
    ),
});

const input = z.object({
  title: label,
  brief: note.describe("Decision criteria and your recommendation in one or two sentences."),
  market: label.describe("Location and currency for price checks."),
  kind: z.enum(["products", "places"]),
  items: z.array(item).min(1).max(12).describe("Strongest matches first. Aim for 4–6 when justified, never pad."),
  hours: z.number().int().min(1).max(720),
});

export type Shortlist = z.infer<typeof input>;

export default defineTool({
  description: `Publish a ranked shopping or places guide with galleries, reviews, citations, offers, collections and follow-up searches. Use for recommendations instead of writing the app yourself. Research first: check current listings in the requested market and read independent tests and owner feedback for each exact pick. Prefer multiple independent sources. Never infer customer sentiment from marketing, fabricate ratings, or claim a price you couldn't verify. Anyone with the link can read it.`,
  inputSchema: input,
  availableInSubagents: false,
  label: { start: () => "Building a shortlist" },
  async execute(data, ctx) {
    const { publishApp } = await import("../lib/pages/pages.js");
    const { shortlist } = await import("../lib/pages/shortlist.js");
    return publishApp(ctx.session.id, ctx.session.auth.current, data.title, shortlist(data), data.hours);
  },
});
