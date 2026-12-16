import { defineTool } from "eve/tools";
import { z } from "zod";

// Slack messages carry only a user ID, never profile data, so pronouns, display names and titles
// have to come from the Web API. If the app install lacks a scope, the error names it.

type SlackUsersInfoResponse = {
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
    user: z.string().min(1).max(32).optional().describe("Slack user ID (U…/W…). Defaults to the person you're talking to right now."),
  }),
  async execute({ user }, ctx) {
    const caller = ctx.session.auth.current;
    const userId = user?.trim().toUpperCase() || (caller?.authenticator === "slack" ? caller.principalId : undefined);
    if (!userId) throw new Error("No user to look up: pass a Slack user ID in `user`.");

    const { slackApi } = await import("../lib/slack/slack-api.js");
    const data = await slackApi<SlackUsersInfoResponse>("users.info", { user: userId }, { signal: ctx.abortSignal });
    if (!data.user) throw new Error("Slack users.info returned no user");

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
