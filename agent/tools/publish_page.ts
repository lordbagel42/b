import { defineTool } from "eve/tools";
import { z } from "zod";

const element = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), style: z.enum(["plain", "bold", "muted"]).optional() }),
  z.object({ type: z.literal("field"), label: z.string(), value: z.string() }),
  z.object({ type: z.literal("input"), id: z.string(), label: z.string(), placeholder: z.string().optional(), multiline: z.boolean().optional() }),
  z.object({ type: z.literal("choice"), id: z.string(), label: z.string(), options: z.array(z.string()).min(2).max(20) }),
  z.object({ type: z.literal("button"), id: z.string(), label: z.string(), style: z.enum(["default", "primary", "danger"]).optional() }),
  z.object({ type: z.literal("link"), label: z.string(), url: z.string().url() }),
  z.object({ type: z.literal("divider") }),
]);

export default defineTool({
  description:
    "Publish a small web page with buttons, text inputs, and choices, and get its link to send. Use it where you can't show buttons, such as WhatsApp or SMS, " +
    "or for a short form. When someone taps a button, you get a message in this conversation naming the button, with whatever they typed or picked. " +
    "Anyone with the link can tap, so don't put secrets on a page. Pages expire (24 hours by default). Pass close with a page id to shut one, or list to see this conversation's pages.",
  inputSchema: z.object({
    title: z.string().max(120).optional().describe("Page heading. Required to publish."),
    elements: z.array(element).max(40).optional().describe("Top to bottom. Needs at least one button to be useful."),
    once: z.boolean().optional().describe("Close the page after the first tap, for one-time choices."),
    hours: z.number().positive().max(24 * 30).optional().describe("How long it stays open. Default 24."),
    close: z.string().optional().describe("Id of a page from this conversation to close instead of publishing."),
    list: z.boolean().optional().describe("List this conversation's recent pages instead of publishing."),
  }),
  availableInSubagents: false,
  label: { start: ({ close, list }) => (close ? "Closing a page" : list ? "Checking my pages" : "Making a page") },
  async execute({ title, elements, once, hours, close, list }, ctx) {
    const pages = await import("../lib/pages.js");
    const sessionId = ctx.session.id;
    if (close) return (await pages.closePage(close, sessionId)) ? { closed: close } : { error: `No open page ${close} in this conversation.` };
    if (list) {
      return {
        pages: (await pages.listPages(sessionId)).map((p) => ({ id: p.id, title: p.title, open: pages.isOpen(p), expiresAt: p.expiresAt })),
      };
    }
    if (!title || !elements?.length) return { error: "Give a title and elements to publish a page." };
    const ids = elements.flatMap((e) => ("id" in e ? [e.id] : []));
    if (new Set(ids).size !== ids.length) return { error: "Element ids must be unique." };
    if (!elements.some((e) => e.type === "button")) return { error: "Add at least one button; taps are how answers reach you." };
    const id = await pages.createPage({ sessionId, auth: ctx.session.auth.current, title, elements, once: !!once, hours: hours ?? 24 });
    const base = process.env.B_PUBLIC_URL ?? "https://b.raygen.dev";
    return { id, url: `${base}/eve/v1/p/${id}` };
  },
});
