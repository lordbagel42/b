import { defineTool } from "eve/tools";
import { z } from "zod";

// Slack messages carry only a user ID, never profile data — so pronouns, display
// names and titles have to come from the Web API. This tool reuses the same bot
// token path as the Slack channel (Vercel Connect, resolved per call), so no new
// secret is stored anywhere. If the app install lacks a scope, the error names it.

type SlackUsersInfoResponse = {
  ok: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  user?: {
    id: string;
    name?: string;
    real_name?: string;
    is_bot?: boolean;
    tz?: string;
    profile?: {
      display_name?: string;
      real_name?: string;
      title?: string;
      pronouns?: string;
      status_text?: string;
      status_emoji?: string;
    };
  };
};

export default defineTool({
  description:
    "Look up a Slack user's profile: pronouns, display name, real name, title, status, timezone. " +
    "Use it whenever you need to refer to someone correctly (pronouns), to attach a human to a raw " +
    "user ID from a message, or for any profile fact messages don't carry. Read-only; anyone in the " +
    "conversation can ask for it.",
  inputSchema: z.object({
    user: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe("Slack user ID (U…/W…). Defaults to the person you're talking to right now."),
  }),
  async execute({ user }, ctx) {
    const caller = ctx.session.auth.current;
    const userId =
      user?.trim().toUpperCase() || (caller?.authenticator === "slack" ? caller.principalId : undefined);
    if (!userId) throw new Error("No user to look up: pass a Slack user ID in `user`.");

    const { connectSlackAdapter } = await import("@vercel/connect/chat");
    const { botToken } = connectSlackAdapter("slack/b");
    const token = typeof botToken === "function" ? await botToken() : botToken;

    const response = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ctx.abortSignal,
    });
    if (!response.ok) throw new Error(`Slack users.info failed: HTTP ${response.status}`);

    const data = (await response.json()) as SlackUsersInfoResponse;
    if (!data.ok || !data.user) {
      const scope = data.needed ? ` (missing scope: ${data.needed}; app currently has: ${data.provided ?? "unknown"})` : "";
      throw new Error(`Slack users.info failed: ${data.error ?? "unknown error"}${scope}`);
    }

    const profile = data.user.profile ?? {};
    const status = profile.status_text ? `${profile.status_emoji ?? ""} ${profile.status_text}`.trim() : undefined;
    return {
      id: data.user.id,
      username: data.user.name,
      realName: profile.real_name ?? data.user.real_name,
      displayName: profile.display_name || undefined,
      pronouns: profile.pronouns || undefined,
      title: profile.title || undefined,
      status,
      timeZone: data.user.tz || undefined,
      isBot: data.user.is_bot,
    };
  },
});
