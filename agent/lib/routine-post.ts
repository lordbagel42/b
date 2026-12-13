import type { Destination } from "./routines";

export async function postRoutine(destination: Destination, text: string) {
  const { post } = await import("../lib/outbound.js");
  if (destination) return post(destination.app, destination.threadId, text, [], "", "a routine's output");
  const { ownerSlackId } = await import("../lib/owner.js");
  const { slackBot } = await import("../lib/slack-bot.js");
  const dm = await (await slackBot()).openDM(ownerSlackId!);
  return post("slack", dm.id, text);
}
