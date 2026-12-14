import { defineTool } from "eve/tools";
import { z } from "zod";

import { screen, screenError, step } from "../lib/live-display.js";

// Every argument that holds data is required: DeepSeek leaves optional object and array fields out.
export default defineTool({
  description:
    "On a live PBX call this sends one link, then updates the same screen until hangup. Include known next screens in steps so taps navigate immediately. Outside calls: " +
    "Publish a simple form or pick list and get its link to send. Use publish_shortlist for researched recommendations and publish_app for custom tasks. For a simple list of four or more things, " +
    "or anything with more than two fields per item: give each option a photo and a link when people pick by looking, then post the link in your reply with one short line saying what is on it. " +
    "Use it too where you can't show buttons, such as WhatsApp or SMS, " +
    "or for a short form. When someone taps a button, you get a message in this conversation naming the button, with whatever they typed or picked. " +
    "Give choice options photos when they're things people pick by looking, such as restaurants or products; a saved file's share link works as a photo. " +
    "Anyone with the link can tap, so don't put secrets on a page. Pages expire: a page takes taps for 30 minutes by default, and a tap after that does nothing, so pass a bigger `hours` when the answer may come later. Close or list pages with manage_pages.",
  inputSchema: screen.extend({
    steps: z
      .array(step)
      .max(20)
      .optional()
      .describe(
        "Live calls only. Prepare a screen per button, or per option of a choice for that button. Only show known information, never a predicted result or confirmation.",
      ),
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
  async execute({ title, elements, once, hours, steps }, ctx) {
    const error = screenError(elements, steps);
    if (error) return { error };
    const { createPage, publishDisplay } = await import("../lib/pages.js");
    const base = process.env.B_PUBLIC_URL ?? "https://b.raygen.dev";
    const caller = ctx.session.auth.current?.attributes;
    if (caller?.via === "voice" && caller.device === "phone" && caller.role === "owner") {
      const display = await publishDisplay(ctx.session.id, title, elements, steps);
      if (!display) return { error: "The call page closed or has a selection waiting. Don't overwrite it." };
      const { id, created } = display;
      if (!created) return { id, updated: true };
      const { textOwner } = await import("../lib/call-handoff.js");
      const url = `${base}/eve/v1/p/${id}`;
      if (await textOwner(`From our call: ${title}\n${url}`)) return { id, sent: true };
      return { id, url, error: "Couldn't send the link. Send this URL with send_message instead." };
    }
    if (steps?.length) return { error: "Prepared steps require a live phone call." };
    const id = await createPage({ sessionId: ctx.session.id, auth: ctx.session.auth.current, title, elements, once, hours });
    return { id, url: `${base}/eve/v1/p/${id}` };
  },
});
