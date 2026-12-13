// The owner's own Slack account, signed in through the same Vercel Connect connector as b's bot
// (slack/b) but with a user subject: b posts as them with slack_as_me, and reads a message they
// reacted to in a channel b isn't in (lib/bug-reaction.ts). The connector is managed by Connect, so
// these user scopes live on it too (data.userScopes, set through PATCH /v2/connect/connectors), and
// Connect syncs them into the Slack app's manifest.
import { connect } from "@vercel/connect/eve";

import { ownerSubject } from "./mcp-servers.js";

// User scopes. The grant has to carry all of them, and a token request has to name the same list,
// so this is the one place they live. reactions:read is what Slack checks before it sends b the
// owner's reactions; the history scopes read the message they reacted to; im:write opens a DM.
export const OWNER_SLACK_SCOPES = [
  "chat:write",
  "reactions:read",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "im:write",
];

const CONNECTOR = "slack/b";

/** For tools: eve asks the owner to sign in to Slack when there's no grant yet, then retries. */
export const ownerSlackAuth = connect({
  connector: CONNECTOR,
  createSubject: ownerSubject,
  tokenParams: { scopes: OWNER_SLACK_SCOPES },
  displayName: "Slack",
  instructions: "Sign in to Slack as yourself, so b can post as you and see your reactions in channels it isn't in.",
});

/** Outside a turn (a reaction event): the owner's token, or undefined when they haven't signed in. */
export async function ownerSlackToken(): Promise<string | undefined> {
  if (!process.env.B_OWNER_SLACK_ID) return undefined;
  try {
    const { getToken } = await import("@vercel/connect");
    return await getToken(CONNECTOR, { subject: ownerSubject(), scopes: OWNER_SLACK_SCOPES });
  } catch (error) {
    if ((error as { code?: string }).code !== "user_authorization_required") console.error("slack-user: no owner token:", error);
    return undefined;
  }
}

/** A Slack Web API client on a user token, shaped like eve's `ctx.slack`. Form-encoded, because some
 * read methods (conversations.history among them) don't take JSON bodies. */
export function slackApiWithToken(token: string) {
  return {
    async request(operation: string, body: unknown) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
        if (value !== undefined) form.set(key, typeof value === "string" ? value : JSON.stringify(value));
      }
      const response = await fetch(`https://slack.com/api/${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
        body: form,
      });
      return response.json();
    },
  };
}
