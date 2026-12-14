import { timingSafeEqual } from "node:crypto";

import type { ApprovalContext } from "eve/tools/approval";

// The Slack user who owns b. Everyone else is a guest, except the owner's own WhatsApp number below.
export const ownerSlackId = process.env.B_OWNER_SLACK_ID;

// The reply gate is OFF (owner request, 2026-12-10): any Slack user who messages b gets a session.
// B_REPLY_ALLOWLIST (comma- or space-separated user IDs) used to decide that, and everyone else got
// one canned line straight from the channel layer and never a session, because guests poking b cost
// model tokens (owner request, 2026-12-09). Cost control is a per-user daily
// spend cap now (lib/quota.ts). Being a guest is
// unchanged either way: slackAuth marks only the owner as "owner", ownerApproval refuses everything
// else, and the channel's owner-only commands still check the ID.
export const replyAllowlist = (process.env.B_REPLY_ALLOWLIST ?? "").split(/[\s,]+/).filter(Boolean);

export function repliesAllowed(userId: string | undefined): boolean {
  return Boolean(userId);
}

type Principal = { authenticator?: string; principalId?: string } | null | undefined;

export function slackAuth(userId: string | undefined) {
  return {
    authenticator: "slack",
    principalType: "user" as const,
    principalId: userId ?? "unknown",
    attributes: { role: userId && userId === ownerSlackId ? "owner" : "guest", user_id: userId ?? "unknown" },
  };
}

// Something acting for the owner rather than the owner typing: an event from a webhook they set up,
// or their coding agent over MCP. It has all their tools and sign-ins, so b can act on events. `via`
// marks it, so approvals, which need them to tap, are refused instead of hanging where nobody sees
// them, and transcripts don't file its words as theirs.
// An eval is a test run against the live agent (evals/): it acts as them so their abilities show up, but
// its do_ calls only dry-run and nothing it says is learned from.
export type Delegate = "events" | "mcp" | "voice" | "eval";

// Only the live PBX socket can speak replies to page taps.
export function delegateAuth(via: Delegate, device?: "speaker" | "phone") {
  const { attributes, ...auth } = slackAuth(ownerSlackId);
  return { ...auth, attributes: { ...attributes, via, ...(device && { device }) } };
}

// Constant-time check of a shared secret from env against `Authorization: Bearer …`.
export function bearerMatches(request: Request, secret: string | undefined, fallback?: string | null) {
  const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || fallback || "";
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// The owner's own handles on each Photon platform: their WhatsApp number in E.164, such as
// +12085550123, and on iMessage both the Apple ID email their Mac's Messages app uses and their
// phone number, which RCS texts from their Android phone arrive from.
const ownerPhone = process.env.B_OWNER_SMS ?? process.env.B_OWNER_WHATSAPP;
const ownerPhotonHandles: Record<string, (string | undefined)[]> = {
  whatsapp: [process.env.B_OWNER_WHATSAPP],
  imessage: [process.env.B_OWNER_IMESSAGE?.toLowerCase(), ownerPhone],
};

export type PhotonPlatform = "whatsapp" | "imessage";

export function isPhotonOwner(platform: PhotonPlatform, handle: string): boolean {
  return !!handle && ownerPhotonHandles[platform].includes(handle.toLowerCase());
}

export function photonAuth(platform: PhotonPlatform, handle: string) {
  return {
    authenticator: platform,
    principalType: "user" as const,
    principalId: handle,
    attributes: { role: isPhotonOwner(platform, handle) ? "owner" : "guest" },
  };
}

// The owner's phone number for SMS through Telnyx, in E.164. Usually the same phone as WhatsApp.
export const ownerSmsNumber = ownerPhone;

// The owner's own phone numbers, in E.164: these are the numbers b is allowed to call without a tap.
// Anything that is not a phone number (for example the Apple ID email in B_OWNER_IMESSAGE) never matches.
function normalizeE164(value: string | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{6,14}$/.test(digits)) return digits;
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;
  if (/^1\d{10}$/.test(digits)) return `+${digits}`;
  return null;
}

// Exported so that "call me" can resolve to the number itself and not just be recognised (lib/pbx.ts).
export const ownerNumbers = [process.env.B_OWNER_SMS, process.env.B_OWNER_WHATSAPP, process.env.B_OWNER_IMESSAGE]
  .map(normalizeE164)
  .filter((n): n is string => n !== null);

export function isOwnerNumber(value: string): boolean {
  const normalized = normalizeE164(value);
  return normalized !== null && ownerNumbers.includes(normalized);
}

// A text's sender number can be forged, so SMS is the owner with `via: "sms"`: like a delegate, it
// can't approve anything (see ownerApproval) and can only text the owner (see outbound.resolve).
export function smsAuth(number: string) {
  return {
    authenticator: "sms",
    principalType: "user" as const,
    principalId: number,
    attributes: { role: number === ownerSmsNumber ? "owner" : "guest", via: "sms" },
  };
}

export function isOwner(principal: Principal): boolean {
  if (principal?.authenticator === "slack") return !!ownerSlackId && principal.principalId === ownerSlackId;
  if (principal?.authenticator === "sms") return !!ownerSmsNumber && principal.principalId === ownerSmsNumber;
  if (principal?.authenticator === "whatsapp" || principal?.authenticator === "imessage") {
    return !!principal.principalId && isPhotonOwner(principal.authenticator, principal.principalId);
  }
  return false;
}

// Approval for the owner's infrastructure connections: tools the server marks read-only or
// non-destructive run freely, everything else asks, and only the owner can answer.
// On a call the approval is texted to their phone (lib/call-handoff.ts); other delegates can't ask anyone.
function ask(ctx: ApprovalContext) {
  const via = ctx.session.auth.current?.attributes.via;
  if (via && via !== "voice") {
    return {
      type: "denied" as const,
      reason: "This needs your owner's approval, which they can only give themselves on Slack, WhatsApp, or iMessage: ask them there.",
    };
  }
  return "user-approval" as const;
}

export function ownerApproval(runsFreely: (ctx: ApprovalContext) => boolean | Promise<boolean> = () => false) {
  return {
    request: (ctx: ApprovalContext) => {
      if (!isOwner(ctx.session.auth.current)) return { type: "denied" as const, reason: "Only b's owner can use this." };
      const hints = ctx.toolAnnotations;
      if (hints?.readOnlyHint === true || hints?.destructiveHint === false) return "not-applicable" as const;
      // Stays synchronous unless the check is async (a credential lookup), so plain policies answer at once.
      const free = runsFreely(ctx);
      return free instanceof Promise
        ? free.then((yes) => (yes ? ("not-applicable" as const) : ask(ctx)))
        : free
          ? ("not-applicable" as const)
          : ask(ctx);
    },
    response: ({ response }: { response: { principal: Principal } }) =>
      isOwner(response.principal) &&
      response.principal?.authenticator !== "sms" &&
      !(response.principal as { attributes?: { via?: unknown } })?.attributes?.via
        ? { status: "allowed" as const }
        : { status: "rejected" as const, reason: "Only b's owner can approve this." },
  };
}
