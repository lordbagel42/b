import { defineTool } from "eve/tools";
import { z } from "zod";

const element = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), style: z.enum(["plain", "bold", "muted"]).optional() }),
  z.object({ type: z.literal("field"), label: z.string(), value: z.string() }),
  z.object({
    type: z.literal("input"),
    id: z.string(),
    label: z.string(),
    placeholder: z.string().optional(),
    multiline: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("choice"),
    id: z.string(),
    label: z.string(),
    options: z
      .array(
        z.union([
          z.string(),
          z.object({
            label: z.string(),
            image: z.string().url().describe("An https photo URL."),
            description: z.string().describe('One short line, or "".'),
          }),
        ]),
      )
      .min(2)
      .max(20)
      .describe(
        "Plain labels, or objects with a photo to show the options as picture cards, such as places or products. Use one kind per choice.",
      ),
  }),
  z.object({ type: z.literal("button"), id: z.string(), label: z.string(), style: z.enum(["default", "primary", "danger"]).optional() }),
  z.object({ type: z.literal("link"), label: z.string(), url: z.string().url() }),
  z.object({ type: z.literal("divider") }),
]);

// Every argument that holds data is required: DeepSeek leaves optional object and array fields out.
export default defineTool({
  description:
    "Publish a simple form or pick list and get its link to send. Use publish_shortlist for researched recommendations and publish_app for custom tasks. For a simple list of four or more things, " +
    "or anything with more than two fields per item: give each option a photo and a link when people pick by looking, then post the link in your reply with one short line saying what is on it. " +
    "Use it too where you can't show buttons, such as WhatsApp or SMS, " +
    "or for a short form. When someone taps a button, you get a message in this conversation naming the button, with whatever they typed or picked. " +
    "Give choice options photos when they're things people pick by looking, such as restaurants or products; a saved file's share link works as a photo. " +
    "Anyone with the link can tap, so don't put secrets on a page. Pages expire: a page takes taps for 30 minutes by default, and a tap after that does nothing, so pass a bigger `hours` when the answer may come later. Close or list pages with manage_pages.",
  inputSchema: z.object({
    title: z.string().min(1).max(120).describe("Page heading."),
    elements: z.array(element).min(1).max(40).describe("Top to bottom. Include at least one button; taps are how answers reach you."),
    once: z.boolean().describe("true closes the page after the first tap, for one-time choices."),
    hours: z
      .number()
      .positive()
      .max(24 * 30)
      .default(0.5)
      .describe(
        "How long the page takes taps, in hours. The default is 0.5 (30 minutes) and a tap after that does nothing, so pass more when the answer may come later, such as 24 for something they will open tomorrow.",
      ),
  }),
  availableInSubagents: false,
  label: { start: () => "Making a page" },
  async execute({ title, elements, once, hours }, ctx) {
    const ids = elements.flatMap((e) => ("id" in e ? [e.id] : []));
    if (new Set(ids).size !== ids.length) return { error: "Element ids must be unique." };
    if (!elements.some((e) => e.type === "button")) return { error: "Add at least one button; taps are how answers reach you." };
    const { createPage } = await import("../lib/pages.js");
    const id = await createPage({ sessionId: ctx.session.id, auth: ctx.session.auth.current, title, elements, once, hours });
    const base = process.env.B_PUBLIC_URL ?? "https://b.raygen.dev";
    return { id, url: `${base}/eve/v1/p/${id}` };
  },
});
