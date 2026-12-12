import { defineDynamicSchedules } from "eve/schedules";
import { never } from "eve/tools/approval";
import { z } from "zod";

import routinesChannel from "../channels/routine-runs";
import { isOwner } from "../lib/owner";
import type { RoutinePayload } from "../lib/routines";

// Routines: the owner asks b to do something on a schedule, from replaying a saved ability (no model
// call: lib/dispatch.ts runs it) to a full turn that can do anything b can. Each routine is its own
// Vercel Schedule, so a new one needs no deploy. A fire starts a fresh turn on the routines channel,
// which posts the reply where the routine was made (agent/channels/routine-runs.ts).

// Every argument is required, with "" or {} for the ones that don't apply: DeepSeek drops optional ones.
const input = z
  .object({
    when: z.string().min(1).describe('The owner\'s own words for the timing, like "every weekday at 7:30am".'),
    task: z.string().describe('What to do each time, as a full instruction to yourself. "" when ability is set and its reply is enough.'),
    ability: z.string().describe('A saved ability slug to replay with no model call, like "lights-on". "" for a full turn that runs task.'),
    args: z.record(z.string(), z.unknown()).describe("The ability's arguments, or {}."),
    quiet: z.boolean().describe("true: post only when something needs the owner's attention. Failures always post."),
  })
  .strict();

export default defineDynamicSchedules({
  description: [
    "Routines: things your owner asked you to do on a schedule. Only your owner has them.",
    'Put the timing in expression: {type:"cron", cron, timezone:"America/Boise"} for recurring, {type:"single", at, timezone} or {type:"delay", minutes} for once. Cron fields are numeric (weekdays 0-6, Sunday 0) and can\'t set both a day of month and a day of week.',
    "After creating one, tell them the cron you chose in plain words so they can catch a misreading.",
    "When the job already has a saved ability (a do_ tool), set ability and args: it then costs no model call. If you just did it by hand, grow the ability first.",
    "Otherwise leave ability empty and write task as a full instruction; each run is a fresh conversation with no memory of this one.",
    'A task can phone your owner: "call my cell with start_call, flow b-voice, message: <what to say>". Calling their own phones needs no approval, so it works unattended.',
    "Results post where the routine was made. Three consecutive failures trigger a pause. Use routine_history for status, debugging, pause/resume, run now and retry (not raw invoke).",
  ].join(" "),
  inputSchema: input,
  tool: "deferred",
  // One shared set for the owner on any app, and nobody else.
  scope: ({ session }) => (isOwner(session.auth.current) ? "owner" : null),
  // The owner asked for it in so many words; a tap to confirm would only slow them down.
  approval: {
    create: () => "not-applicable",
    update: () => "not-applicable",
    enable: never(),
    disable: never(),
    invoke: never(),
    delete: never(),
  },
  async preparePayload(payload: z.infer<typeof input>, context): Promise<RoutinePayload> {
    if (payload.ability && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(payload.ability)) throw new Error(`${payload.ability} isn't an ability slug.`);
    if (!payload.ability && !payload.task.trim()) throw new Error("Give a task, or an ability to replay.");
    if (payload.ability) {
      const { all } = await import("../lib/abilities.js");
      const found = (await all(context.abortSignal)).find((a) => a.slug === payload.ability);
      if (!found?.run.length)
        throw new Error(`No saved ability ${payload.ability} with calls to replay. Grow it first, or use a task instead.`);
    }
    const { currentChat } = await import("../lib/outbound.js");
    const destination: RoutinePayload["destination"] = await currentChat(context.session.auth.current, context.channel?.metadata).catch(
      () => null,
    );
    const prepared = { ...payload, task: payload.task.trim(), destination };
    const { remember } = await import("../lib/routines.js");
    await remember(context.name, prepared);
    return prepared;
  },
  // Runs as the owner, marked as a routine so nothing waits on a tap nobody will give.
  auth: ({ principal }) => (isOwner(principal) ? { attributes: { role: "owner", user_id: principal.principalId, via: "routine" } } : null),
  async run({ payload, occurrence, schedule, to }) {
    const { failingStreak, paused, pauseNotified, started, FAILURES_TO_PAUSE, ROUTINE_ABILITY } = await import("../lib/routines.js");
    const display = occurrence.displayName ?? occurrence.name;
    const { retry, error: failing } = await failingStreak(occurrence.name, occurrence.executionId);
    if (retry && !failing) return;
    if (failing) {
      if (!retry) {
        await schedule.disable();
        await paused(occurrence.name, occurrence.executionId, failing);
      }
      const { shouldNotify } = await import("../lib/notifications.js");
      if (
        !(await shouldNotify({
          source: "routine",
          id: occurrence.name,
          eventId: `${occurrence.executionId}:paused`,
          title: display,
          status: "paused",
          failed: true,
        }))
      ) {
        await pauseNotified(occurrence.name, occurrence.executionId);
        return;
      }
      const { post } = await import("../lib/outbound.js");
      const text = `I paused the routine *${display}*: its last ${FAILURES_TO_PAUSE} runs failed. Latest error: ${failing}`;
      const dmOwner = async () => {
        const { ownerSlackId } = await import("../lib/owner.js");
        const { slackBot } = await import("../lib/slack-bot.js");
        const dm = await (await slackBot()).openDM(ownerSlackId!);
        await post("slack", dm.id, text);
      };
      if (payload.destination) await post(payload.destination.app, payload.destination.threadId, text).catch(dmOwner);
      else await dmOwner();
      await pauseNotified(occurrence.name, occurrence.executionId);
      return;
    }
    // Catch-up: a fire that arrives over an hour late (an outage, a stuck queue) is skipped, not
    // replayed, so a morning text doesn't land at night. Within the hour it runs once, late.
    const lateMs = Date.now() - Date.parse(occurrence.scheduledAt);
    if (lateMs > 60 * 60 * 1000) {
      console.log(
        `routine_run ${JSON.stringify({ routine: display, execution: occurrence.executionId, state: "skipped", lateMin: Math.round(lateMs / 60000) })}`,
      );
      return;
    }
    // Recorded once; a provider retry sends again, and eve dedupes that by the idempotency key.
    await started(occurrence.executionId, occurrence.name, display, payload.destination);
    console.log(
      `routine_run ${JSON.stringify({ routine: display, execution: occurrence.executionId, state: "started", kind: payload.ability ? "ability" : "turn" })}`,
    );
    const header = `[routine · ${display} · ${payload.when} · scheduled for ${occurrence.scheduledAt}]`;
    const message = payload.ability
      ? `${header}\n${ROUTINE_ABILITY} ${payload.ability} ${JSON.stringify(payload.args)}`
      : [
          header,
          "Your owner set this up to run on its own. Nobody is in this conversation: just do it, and your final reply is posted to them.",
          payload.quiet
            ? "It's a quiet routine: unless something needs their attention, end with exactly: nothing open (that reply is dropped)."
            : "Keep the reply short, like a text.",
          "",
          payload.task,
        ].join("\n");
    await to(routinesChannel, {
      routine: occurrence.name,
      display: display,
      executionId: occurrence.executionId,
      destination: payload.destination,
      quietAbility: payload.quiet ? payload.ability : "",
    }).send(message, { idempotencyKey: `routine:${occurrence.executionId}`, title: display });
  },
});
