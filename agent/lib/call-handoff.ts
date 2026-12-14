// On a call, anything that needs a screen goes to the owner's phone by text, like a person would:
// an approval or a choice becomes a one-tap page, a sign-in becomes its link. Tapping answers the
// waiting request, so the turn carries on while they're still on the call.
import type { InteractionOpenedData } from "eve/events";

import { delegateAuth } from "./owner.js";

const APPS = ["imessage", "whatsapp", "slack"] as const;

export async function textOwner(markdown: string) {
  const { resolve, post } = await import("./outbound.js");
  for (const app of APPS) {
    const dest = await resolve(delegateAuth("voice") as never, app, "").catch(() => null);
    if (!dest || "error" in dest) continue;
    try {
      await post(dest.app, dest.threadId, markdown);
      return true;
    } catch (error) {
      console.error("call handoff text failed", app, error);
    }
  }
  return false;
}

/** Texts the owner what an open request needs from them. False when there was nothing to text. */
export async function handOff(sessionId: string, data: InteractionOpenedData) {
  const { request } = data;
  const link = request.signIn?.url ?? request.link?.url;
  if (request.kind === "sign-in" && link) {
    return textOwner(`From our call: sign in to ${request.signIn?.displayName ?? request.signIn?.name ?? "finish that"}: ${link}`);
  }
  const options = request.options ?? [];
  if (!options.length) return false;
  const { createPage } = await import("./pages.js");
  const id = await createPage({
    sessionId,
    auth: delegateAuth("voice"),
    title: request.title ?? (request.kind === "approval" ? "b needs your OK" : "b has a question"),
    elements: [
      { type: "text", text: request.prompt },
      { type: "answer", interactionId: data.interactionId },
      ...options.map((o) => ({ type: "button" as const, id: o.id, label: o.label, style: o.style })),
    ],
    once: true,
    hours: 2,
  });
  const url = `${process.env.B_PUBLIC_URL ?? "https://b.raygen.dev"}/eve/v1/p/${id}`;
  const prompt = request.prompt.length > 200 ? `${request.prompt.slice(0, 200)}…` : request.prompt;
  return textOwner(`From our call: ${prompt}\n${url}`);
}
