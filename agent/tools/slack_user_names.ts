import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { userNames } from "../lib/slack/slack-read.js";

const slack_user_names = defineTool({
  description:
    "Turn several Slack user IDs (such as <@U…> mentions in messages you read) into display names in one call. " +
    "For one person's full profile, use slack_profile. Read-only.",
  inputSchema: z.object({ users: z.array(z.string().min(1).max(32)).min(1).max(50).describe("Slack user IDs (U…/W…).") }),
  async execute({ users }, ctx) {
    const names = await userNames(users.map((u) => u.trim().toUpperCase()), ctx.abortSignal);
    return { names: Object.fromEntries([...names].map(([id, name]) => [id, name ?? null])) };
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? slack_user_names : null));
