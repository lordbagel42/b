// Telnyx webhook forwarding: each accepted event becomes one short summary for the owner's
// WhatsApp. This module never replies by SMS and never starts a chat session. The WhatsApp and
// database imports stay lazy inside forwardToOwnerWhatsApp, so importing this file is cheap and
// opens nothing.
import { timingSafeEqual } from "node:crypto";

import { verifyTelnyx } from "./telnyx.js";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TEXT_CHARS = 400;
const MAX_SUMMARY_CHARS = 800;

export type HookDeps = {
  verify?: (request: Request, rawBody: string) => boolean;
  forward?: (text: string) => Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Ids and statuses are text in Telnyx events. A number still reads fine, and anything else is
// treated as absent rather than printed as an object.
function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

// The phone number inside a Telnyx from or to entry, or "" when it cannot be read.
function phoneOf(value: unknown): string {
  if (!isRecord(value)) return "";
  return typeof value.phone_number === "string" ? value.phone_number : "";
}

/**
 * The one line, or three lines for a text, that an inbound Telnyx event becomes on WhatsApp.
 * Never throws. Anything unreadable is an unknown event.
 */
export function telnyxSummary(body: unknown): string {
  try {
    const root = isRecord(body) ? body : {};
    const data = isRecord(root.data) ? root.data : {};
    const payload = isRecord(data.payload) ? data.payload : {};
    const eventType = typeof data.event_type === "string" && data.event_type.length > 0 ? data.event_type : undefined;

    let summary: string;
    if (eventType === "message.received") {
      const from = phoneOf(payload.from);
      const ours = Array.isArray(payload.to) ? phoneOf(payload.to[0]) : "";
      const text = typeof payload.text === "string" ? payload.text : "";
      const lines = [`telnyx · text from ${from} to ${ours}`];
      if (text.length === 0) {
        lines.push("(no text)");
      } else {
        const clipped = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
        lines.push(`"${clipped}"`);
      }
      const mediaCount = Array.isArray(payload.media) ? payload.media.length : 0;
      if (mediaCount > 0) lines.push(`${mediaCount} media`);
      summary = lines.join("\n");
    } else {
      const parts = [`telnyx · ${eventType ?? "unknown event"}`];
      const id = textOf(payload.id ?? payload.call_control_id);
      if (id) parts.push(`id ${id}`);
      const status = textOf(payload.status);
      if (status) parts.push(`status ${status}`);
      summary = parts.join(" · ");
    }
    return summary.length > MAX_SUMMARY_CHARS ? summary.slice(0, MAX_SUMMARY_CHARS) : summary;
  } catch {
    return "telnyx · unknown event";
  }
}

/**
 * Whether the `?k=` token on the request matches the shared hook secret. The expected value
 * defaults to B_TELNYX_HOOK read at call time, so tests can set it. A missing expected value
 * fails closed.
 */
export function hookTokenMatches(request: Request, expected: string | undefined = process.env.B_TELNYX_HOOK): boolean {
  if (!expected) return false;
  let given = "";
  try {
    given = new URL(request.url).searchParams.get("k") ?? "";
  } catch {
    try {
      given = new URL(request.url, "https://b.invalid").searchParams.get("k") ?? "";
    } catch {
      return false;
    }
  }
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Forwards one summary to the owner's WhatsApp chat, which they must have opened by messaging b first. */
export async function forwardToOwnerWhatsApp(text: string): Promise<void> {
  const handle = process.env.B_OWNER_WHATSAPP;
  if (!handle) throw new Error("B_OWNER_WHATSAPP isn't set, so b has no WhatsApp number to forward to.");
  const { chatFor } = await import("./photon-chats.js");
  const threadId = await chatFor("whatsapp", handle);
  if (!threadId) throw new Error(`b has no WhatsApp chat with ${handle} yet.`);
  const { post } = await import("./outbound.js");
  await post("whatsapp", threadId, text);
}

/**
 * The whole Telnyx webhook route. Accepts a request with a valid hook token or a valid Telnyx
 * signature, forwards a summary of each accepted event, and answers 200 once accepted so Telnyx
 * does not retry. It never throws for a malformed body or a failed forward.
 */
export async function handleTelnyxHook(request: Request, deps: HookDeps = {}): Promise<Response> {
  const declared = Number(request.headers.get("content-length")) || 0;
  if (declared > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });

  const verify = deps.verify ?? verifyTelnyx;
  let accepted = hookTokenMatches(request);
  if (!accepted) {
    try {
      accepted = verify(request, rawBody);
    } catch {
      accepted = false;
    }
  }
  if (!accepted) return new Response("forbidden", { status: 403 });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (error) {
    console.error("telnyx hook: malformed JSON body", error);
    return new Response(null, { status: 200 });
  }

  const summary = telnyxSummary(parsed);
  // The event type alone, never the text: this line is what proves a delivery in the logs.
  const type = isRecord(parsed) && isRecord(parsed.data) && typeof parsed.data.event_type === "string" ? parsed.data.event_type : "unknown event";
  try {
    await (deps.forward ?? forwardToOwnerWhatsApp)(summary);
    console.info("telnyx forward sent", { type, chars: summary.length });
  } catch (error) {
    console.error("telnyx forward failed", { type, error });
  }
  return new Response(null, { status: 200 });
}
