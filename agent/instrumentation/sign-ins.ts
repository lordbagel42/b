import { defineInstrumentation } from "eve/instrumentation";

// One log line when a sign-in prompt opens and one when it ends (connected, withdrawn by a new
// message, or cancelled), so repeated sign-ins can be counted with get_runtime_logs (query "sign_in").
// The connection's name only, never the link or code.
// The settled event doesn't repeat the connection name, so remember it from the opened one.
const names = new Map<string, string | undefined>();

export default defineInstrumentation({
  events: {
    "interaction.opened": (event) => {
      const e = event;
      if (e.kind !== "sign-in") return;
      if (names.size > 200) names.clear();
      names.set(e.interactionId, e.signIn?.name);
      console.log(`sign_in ${JSON.stringify({ state: "opened", connection: e.signIn?.name, id: e.interactionId, session: e.scope?.rootSessionId })}`);
    },
    "interaction.settled": (event) => {
      const e = event;
      if (e.kind !== "sign-in") return;
      const connection = names.get(e.interactionId);
      names.delete(e.interactionId);
      console.log(`sign_in ${JSON.stringify({ state: e.outcome, connection, id: e.interactionId, session: e.scope?.rootSessionId })}`);
    },
  },
});
