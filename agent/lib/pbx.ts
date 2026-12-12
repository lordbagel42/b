// Client for raygen's PBX outbound-call API. Placing a call rings a real phone and costs money,
// so the tools that use this are owner-only and start_call needs their approval.
import { ownerNumbers } from "./owner.js";

export const FLOWS = ["ring", "b-voice", "codex-voice", "ha-voice"] as const;
export type Flow = (typeof FLOWS)[number];

export type Target = { type: "pstn"; number: string } | { type: "sccp"; device: string };

export type RequestedBy = { agent: string; channel: string; user?: string; reason?: string };

export type Call = {
  call_id: string;
  /** AudioSocket UUID assigned by the PBX, independent of the API call_id. */
  b_call_id?: string;
  state: string;
  cause?: string;
  target: Target;
  flow: Flow;
  requested_by?: RequestedBy;
  created_at: string;
  answered_at?: string;
  ended_at?: string;
  duration_s?: number;
};

// Friendly names for phones on the PBX.
const ALIASES: Record<string, Target> = {
  "desk phone": { type: "sccp", device: "SEP0C2724317F2E" },
};
// They also call the desk phone their Cisco phone.
for (const name of ["cisco phone", "cisco ip phone", "ip phone"]) ALIASES[name] = ALIASES["desk phone"];

// What the owner calls their own mobile out loud. "Call me on my cell" is their number, not a parsing
// error, and the model shouldn't have to know the digits to ring it. Checked after ALIASES, so "desk
// phone" still means the Cisco set.
const OWN_ALIASES = ["me", "cell", "cell phone", "mobile", "phone", "number"];

// PBX extensions with a phone on them (sccp.conf on the PBX). The owner reaches b by dialing 222
// from any of them; that's the PBX's dialplan, not a call b places.
const EXTENSIONS: Record<string, Target> = { "6738": ALIASES["desk phone"] };
export const B_EXTENSION = "222";

export function pbxConfigured(): boolean {
  return !!process.env.PBX_CALLS_URL && !!process.env.PBX_CALLS_TOKEN;
}

// Turns "desk phone", an extension like 6738, a SEP device name, or a phone number into a call target. US numbers
// without a country code become +1 numbers; anything else must already start with "+".
export function parseTarget(to: string): Target | { error: string } {
  const text = to.trim();
  const spoken = text.toLowerCase().replace(/^(my|the)\s+/, "");
  const alias = ALIASES[spoken];
  if (alias) return alias;
  const own = OWN_ALIASES.includes(spoken) ? ownerNumbers[0] : undefined;
  if (own) return { type: "pstn", number: own };
  if (/^SEP[0-9A-F]{12}$/i.test(text)) return { type: "sccp", device: text.toUpperCase() };
  const ext = text.toLowerCase().replace(/^(ext(ension)?\.?|x)\s*/, "");
  if (/^\d{3,4}$/.test(ext)) {
    if (EXTENSIONS[ext]) return EXTENSIONS[ext];
    if (ext === B_EXTENSION) return { error: `${ext} is your own extension: it's how your owner dials you, not something you can call.` };
    return { error: `Extension ${ext} has no phone on it. Known extensions: ${Object.keys(EXTENSIONS).join(", ")}.` };
  }
  const digits = text.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{6,14}$/.test(digits)) return { type: "pstn", number: digits };
  if (/^\d{10}$/.test(digits)) return { type: "pstn", number: `+1${digits}` };
  if (/^1\d{10}$/.test(digits)) return { type: "pstn", number: `+${digits}` };
  return { error: `"${to}" isn't a phone number, an extension, a SEP device name, or a known phone like "desk phone".` };
}

/** Whether a SEP device is one of the owner's named phones. */
export function isOwnPhone(device: string) {
  return Object.values(ALIASES).some((t) => t.type === "sccp" && t.device === device);
}

export function describeTarget(target: Target): string {
  if (target.type === "pstn") return target.number;
  const alias = Object.entries(ALIASES).find(([, t]) => t.type === "sccp" && t.device === target.device);
  const ext = Object.entries(EXTENSIONS).find(([, t]) => t.type === "sccp" && t.device === target.device)?.[0];
  return alias ? `${alias[0]} (ext ${ext ?? "?"}, ${target.device})` : target.device;
}

// Plain messages b can repeat to its owner for each failure the contract defines.
function failure(status: number, detail: string): string {
  const why = detail ? `: ${detail}` : "";
  switch (status) {
    case 400:
      return `The PBX rejected the request${why}`;
    case 401:
      return "The PBX rejected b's token (PBX_CALLS_TOKEN). Your owner needs to fix it on Vercel.";
    case 403:
      return `The PBX won't call that number because it isn't on its allowlist${why}. Your owner can add it on the PBX.`;
    case 404:
      return "The PBX has no call with that ID.";
    case 429:
      return `The PBX is at its limit for calls right now${why}. Wait for the current call to end, or try again in a bit.`;
    case 503:
      return "The PBX can't reach Asterisk (AMI) right now, so it can't place or control calls. Try again shortly.";
    default:
      return `The PBX answered ${status}${why}`;
  }
}

// A 409 from POST /v1/calls: the target isn't one of the owner's own phones, so the PBX wants a
// confirmation token back. The token only ever comes from here, never from the model.
export type NeedsConfirmation = { needsConfirmation: true; dial: string; token: string; expires_at?: string };

export async function pbx<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T | NeedsConfirmation | { error: string }> {
  const base = process.env.PBX_CALLS_URL!.replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${process.env.PBX_CALLS_TOKEN}`,
        // pbx-calls.raygen.dev sits behind Cloudflare Access, like the Satellites.
        "cf-access-client-id": process.env.B_ACCESS_CLIENT_ID ?? "",
        "cf-access-client-secret": process.env.B_ACCESS_CLIENT_SECRET ?? "",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return { error: `Couldn't reach the PBX: ${(error as Error).message}` };
  }
  const text = await res.text();
  if (res.status === 409) {
    try {
      const parsed = JSON.parse(text) as { error?: string; dial?: string; confirmation_token?: string; expires_at?: string };
      if (parsed.error === "needs_confirmation" && parsed.dial && parsed.confirmation_token) {
        return { needsConfirmation: true, dial: parsed.dial, token: parsed.confirmation_token, expires_at: parsed.expires_at };
      }
    } catch {}
  }
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      detail = String(parsed.message ?? parsed.error ?? detail);
    } catch {}
    return { error: failure(res.status, detail.trim()) };
  }
  return (text ? JSON.parse(text) : {}) as T;
}
