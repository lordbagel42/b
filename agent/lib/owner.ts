import { timingSafeEqual } from "node:crypto";

import type { ApprovalContext } from "eve/tools/approval";

// The Slack user who owns b. Everyone else is a guest, except the owner's own WhatsApp number below.
export const ownerSlackId = process.env.B_OWNER_SLACK_ID;

// Extra Slack users b talks to, from B_REPLY_ALLOWLIST (comma- or space-separated user IDs).
// Everyone else gets a one-line reply straight from the channel layer and never a session:
// guests poking b cost model tokens and add nothing (owner request, 2026-12-09). The owner
// is always allowed.
export const replyAllowlist = (process.env.B_REPLY_ALLOWLIST ?? "")
  .split(/[\s,]+/)
  .filter(Boolean);

export function repliesAllowed(userId: string | undefined): boolean {
  if (!userId) return false;
  return userId === ownerSlackId || replyAllowlist.includes(userId);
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

// Something acting for the owner rather than the owner typing: an event from a webhook he set up,
// or his coding agent over MCP. It has all his tools and sign-ins, so b can act on events. `via`
// marks it, so approvals, which need him to tap, are refused instead of hanging where nobody sees
// them, and transcripts don't file its words as his.
export type Delegate = "events" | "mcp";

export function delegateAuth(via: Delegate) {
  const { attributes, ...auth } = slackAuth(ownerSlackId);
  return { ...auth, attributes: { ...attributes, via } };
}

// Constant-time check of a shared secret from env against `Authorization: Bearer …`.
export function bearerMatches(request: Request, secret: string | undefined, fallback?: string | null) {
  const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || fallback || "";
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}


// The owner's own handle on each Photon platform: their WhatsApp number in E.164, such as
// +12085550123, and the Apple ID email their Mac's Messages app uses for iMessage.
const ownerPhotonHandles: Record<string, string | undefined> = {
  whatsapp: process.env.B_OWNER_WHATSAPP,
  imessage: process.env.B_OWNER_IMESSAGE?.toLowerCase(),
};

export type PhotonPlatform = "whatsapp" | "imessage";

export function isPhotonOwner(platform: PhotonPlatform, handle: string): boolean {
  const owner = ownerPhotonHandles[platform];
  return !!owner && handle.toLowerCase() === owner;
}

export function photonAuth(platform: PhotonPlatform, handle: string) {
  return {
    authenticator: platform,
    principalType: "user" as const,
    principalId: handle,
    attributes: { role: isPhotonOwner(platform, handle) ? "owner" : "guest" },
  };
}

export function isOwner(principal: Principal): boolean {
  if (principal?.authenticator === "slack") return !!ownerSlackId && principal.principalId === ownerSlackId;
  if (principal?.authenticator === "whatsapp" || principal?.authenticator === "imessage") {
    return !!principal.principalId && isPhotonOwner(principal.authenticator, principal.principalId);
  }
  return false;
}

// Approval for the owner's infrastructure connections: tools the server marks read-only or
// non-destructive run freely, everything else asks, and only the owner can answer.
export function ownerApproval(runsFreely: (ctx: ApprovalContext) => boolean = () => false) {
  return {
    request: (ctx: ApprovalContext) => {
      if (!isOwner(ctx.session.auth.current)) return { type: "denied" as const, reason: "Only b's owner can use this." };
      const hints = ctx.toolAnnotations;
      if (hints?.readOnlyHint === true || hints?.destructiveHint === false || runsFreely(ctx)) return "not-applicable" as const;
      if (ctx.session.auth.current?.attributes.via) {
        return { type: "denied" as const, reason: "This needs your owner's approval, which he can only give himself: ask him on Slack or WhatsApp." };
      }
      return "user-approval" as const;
    },
    response: ({ response }: { response: { principal: Principal } }) =>
      isOwner(response.principal)
        ? { status: "allowed" as const }
        : { status: "rejected" as const, reason: "Only b's owner can approve this." },
  };
}
