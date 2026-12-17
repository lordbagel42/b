// Background work that needs the owner's tools (the atlas, Home Assistant, Executor), which a markdown
// schedule doesn't get because it runs as the app. Each run is a fresh turn on the routines channel as
// the owner with `via: "routine"`, so approvals are refused instead of waiting on a tap, the run is
// recorded with routine runs, and the final reply reaches the owner's Slack DM (postReply, unlike the
// owner's own routines) unless it is exactly "nothing open". Names start with "b:" so they never mix
// with a routine the owner made, and the auth carries `ownRun`, so the run's words aren't filed or
// learned from as the owner's and it can read Vercel but not change it (lib/caller.ts isOwnRun).
//
// `header: false` posts the reply with no bold title above it, for runs that should read as b
// talking, like the curiosity ones.
import type { ScheduleToFn } from "eve/schedules";

import routinesChannel from "../../channels/routine-runs.js";

export async function startOwnerRun(to: ScheduleToFn, name: string, display: string, task: string, header = true) {
  const { ownerSlackId, slackAuth } = await import("../owner.js");
  const { started } = await import("./routines.js");
  const auth = slackAuth(ownerSlackId);
  // One run per schedule per hour, even if the cron fires twice.
  const executionId = `${name}:${new Date().toISOString().slice(0, 13)}`;
  await started(executionId, name, display);
  const message = [
    `[${display} · ${new Date().toISOString()}]`,
    "Nobody is in this conversation. Your final reply is sent to your owner's Slack DM as is; when there's nothing worth their attention, your entire final reply is exactly: nothing open (that reply is dropped).",
    "",
    task,
  ].join("\n");
  await to(routinesChannel, { routine: name, display, executionId, postReply: true, header }).send(message, {
    auth: { ...auth, attributes: { ...auth.attributes, via: "routine", ownRun: "yes" } },
    idempotencyKey: `routine:${executionId}`,
    title: display,
  });
}
