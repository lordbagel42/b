import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { photonJson } from "../lib/photon/photon.js";

// b's own address; any address at the domain receives, but new mail always goes out from this one.
const FROM = process.env.B_EMAIL_ADDRESS ?? "b@b.raygen.dev";

type Sent = { id: string };

const send_email = defineTool({
  description:
    `Send an email from your own address, ${FROM}. Pass to "" to reply to the email this conversation is about; ` +
    "the reply threads under it, goes to its sender and the other people on it, and comes from the address it was sent to. " +
    "Otherwise pass one or more addresses to start a new email. Nothing you write in an email conversation reaches anyone " +
    "except through this tool. Only email people when an automation or your owner's wishes call for it.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    to: z.string().describe('Comma-separated recipient addresses, or "" to reply to the current email.'),
    subject: z.string().describe('Subject line. For a reply, "" keeps "Re: <original subject>".'),
    text: z.string().min(1).describe("The body, as plain text: no markdown."),
  }),
  async execute({ to, subject, text }, ctx) {
    const attributes = ctx.session.auth.current?.attributes ?? {};
    // Email takes plain text or HTML; Photon refuses markdown bodies.
    const content = { type: "text", format: "plain", text };
    const email = subject.trim() ? { email: { subject: subject.trim() } } : {};

    if (!to.trim()) {
      const { email_space, email_agent, email_message } = attributes;
      if (typeof email_space !== "string" || typeof email_agent !== "string") {
        return { sent: false, error: "This conversation isn't about an email, so there's nothing to reply to: pass `to`." };
      }
      const sent = await photonJson<Sent>("POST", "/messages", {
        spaceId: email_space,
        senderId: email_agent,
        ...(typeof email_message === "string" && { parentMessageId: email_message }),
        content,
        ...email,
      });
      return { sent: true, reply: true, messageId: sent.id };
    }

    const addresses = [...new Set(to.split(/[\s,;]+/).filter(Boolean).map((address) => address.toLowerCase()))].filter(
      (address) => address !== FROM.toLowerCase(),
    );
    if (!addresses.length) return { sent: false, error: "No recipients." };
    if (addresses.length > 50) return { sent: false, error: "At most 50 recipients." };
    const user = (handle: string) => photonJson<{ id: string }>("POST", "/users", { platform: "email", handle });
    const [sender, ...recipients] = await Promise.all([FROM, ...addresses].map(user));
    const space = await photonJson<{ id: string }>("POST", "/spaces", {
      platform: "email",
      participantIds: [sender!.id, ...recipients.map((recipient) => recipient.id)],
    });
    // Explicit recipients, so Photon never addresses it as a reply to older mail in the Space.
    const sent = await photonJson<Sent>("POST", "/messages", {
      spaceId: space.id,
      senderId: sender!.id,
      content,
      email: { to: addresses.map((address) => ({ address })), subject: subject.trim() },
    });
    return { sent: true, from: FROM, to: addresses, messageId: sent.id };
  },
});

// Owner powers: the owner, their coding agent, and events (which run as their delegate) can email.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? send_email : null));
