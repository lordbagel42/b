import { defineChannel, GET } from "eve/channels";

import { NOTHING_OPEN } from "../lib/call-ends";
import type { Destination } from "../lib/routines";

// Where routine runs happen (agent/schedules/routines.ts): one session per fire, with nobody in it.
// b's final reply is posted to the chat the routine was made in, or the owner's Slack DM when it
// has none. A quiet routine ends with "nothing open", which is dropped; a failed run always speaks up.

type Target = { routine: string; display: string; executionId: string; destination: Destination; quietAbility: string };

async function post(destination: Destination, text: string) {
  const { post } = await import("../lib/outbound.js");
  if (destination) return post(destination.app, destination.threadId, text, [], "", "a routine's output");
  const { ownerSlackId } = await import("../lib/owner.js");
  const { slackBot } = await import("../lib/slack-bot.js");
  const dm = await (await slackBot()).openDM(ownerSlackId!);
  return post("slack", dm.id, text);
}

export default defineChannel({
  state: { routine: "", display: "", executionId: "", destination: null as Destination, quietAbility: "", replayed: false, deliveryError: "" },
  metadata: (state) => ({ routine: state.display }),
  // Runs start from the schedule, not a request; eve needs a route to build the channel.
  routes: [GET("/eve/v1/routines/health", async () => new Response("ok"))],
  context: (state) => ({ state }),
  async receive({ message, target, ...send }, { from }) {
    const routine = target as unknown as Target;
    // send carries the schedule creator's auth and the run's idempotency key.
    return await from(`routine:${routine.executionId}`).send(message, { ...send, state: routine } as never);
  },
  events: {
    "call.settled"({ data }, ctx) {
      // Only silence a successful replay. If dispatch falls back to the model, its reply
      // may explain a failure that still needs the owner's attention.
      const state = ctx.channel.state;
      const output = data.output as { slug?: unknown; ok?: unknown } | undefined;
      if (state.quietAbility && output?.slug === state.quietAbility) {
        state.replayed = data.outcome === "completed" && output.ok === true;
      }
    },
    async "content.completed"(event, ctx) {
      const { data } = event;
      if (data.kind !== "text" || data.phase !== "reply" || typeof data.value !== "string") return;
      const text = data.value.trim();
      if (!text || NOTHING_OPEN.test(text)) return;
      const state = ctx.channel.state;
      // The full output goes to Blob; the run record keeps a pointer, not the text.
      const { put } = await import("@vercel/blob");
      await put(`routines/${state.display}/${state.executionId}.md`, data.value, {
        access: "private",
        contentType: "text/markdown",
        addRandomSuffix: false,
        allowOverwrite: true,
      }).catch((error) => console.error("routine output save failed", error));
      if (state.replayed) return;
      try {
        await post(state.destination, `*${state.display}*\n${text}`);
      } catch (error) {
        state.deliveryError = `Delivery failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async "turn.settled"(event, ctx) {
      const state = ctx.channel.state;
      const completed = event.data.outcome === "completed";
      const note = completed ? state.deliveryError || undefined : (event.data.error?.message ?? event.data.outcome);
      const ok = completed && !state.deliveryError;
      const { finished } = await import("../lib/routines.js");
      await finished(state.executionId, ok, note).catch((error) => console.error("routine run record failed", error));
      // One line per run, so a failed routine shows up in the runtime logs (query "routine_run").
      console.log(`routine_run ${JSON.stringify({ routine: state.display, execution: state.executionId, state: ok ? "ok" : "failed", error: note })}`);
      // A run that breaks always says so, quiet or not.
      if (!completed) await post(state.destination, `Routine *${state.display}* failed: ${note}`).catch((error) => console.error("routine failure notice failed", error));
    },
  },
});
