import type { ApprovalContext } from "eve/tools/approval";

// The Slack user who owns b. Everyone else is a guest.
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

export function isOwner(principal: Principal): boolean {
  return principal?.authenticator === "slack" && !!ownerSlackId && principal.principalId === ownerSlackId;
}

// Approval for the owner's infrastructure connections: tools the server marks read-only or
// non-destructive run freely, everything else asks, and only the owner can answer.
export function ownerApproval(runsFreely: (ctx: ApprovalContext) => boolean = () => false) {
  return {
    request: (ctx: ApprovalContext) => {
      if (!isOwner(ctx.session.auth.current)) return { type: "denied" as const, reason: "Only b's owner can use this." };
      const hints = ctx.toolAnnotations;
      if (hints?.readOnlyHint === true || hints?.destructiveHint === false || runsFreely(ctx)) return "not-applicable" as const;
      return "user-approval" as const;
    },
    response: ({ response }: { response: { principal: Principal } }) =>
      isOwner(response.principal)
        ? { status: "allowed" as const }
        : { status: "rejected" as const, reason: "Only b's owner can approve this." },
  };
}
