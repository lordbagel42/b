// Telnyx SMS: verifying its webhooks and sending texts from b's number.
import { createPublicKey, verify } from "node:crypto";

// Telnyx retries for a few minutes; older signatures are replays.
const MAX_SKEW_SECONDS = 300;
// DER header for a raw 32-byte Ed25519 public key, the form Telnyx's portal shows in base64.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Checks `telnyx-signature-ed25519` over `{timestamp}|{raw body}` with TELNYX_PUBLIC_KEY. */
export function verifyTelnyx(request: Request, rawBody: string, now = Date.now()): boolean {
  const publicKey = process.env.TELNYX_PUBLIC_KEY;
  const signature = request.headers.get("telnyx-signature-ed25519");
  const timestamp = request.headers.get("telnyx-timestamp");
  if (!publicKey || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64")]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(`${timestamp}|${rawBody}`), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

// Telnyx refuses texts longer than this.
const MAX_TEXT = 1600;

// Splits at the last paragraph, line, or space break that fits, so each part reads on its own.
function chunks(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_TEXT) {
    const window = rest.slice(0, MAX_TEXT);
    const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find((i) => i > MAX_TEXT / 2) ?? MAX_TEXT;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Sends a text, in several parts when it's too long for one, and returns the first part's id.
 * `from` defaults to b's number, TELNYX_NUMBER. Throws with Telnyx's error body.
 */
export async function sendSms(to: string, text: string, from = process.env.TELNYX_NUMBER): Promise<string> {
  if (!from) throw new Error("TELNYX_NUMBER isn't set, so b has no number to text from.");
  let firstId: string | undefined;
  for (const part of chunks(text)) {
    const response = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, text: part }),
    });
    if (!response.ok) throw new Error(`Telnyx send failed (${response.status}): ${await response.text()}`);
    firstId ??= ((await response.json()) as { data: { id: string } }).data.id;
  }
  if (!firstId) throw new Error("There was no text to send.");
  return firstId;
}
