import { defineHook } from "eve/hooks";

// Charges each model run's cost to the Slack user the session is acting for (lib/models/quota.ts).
export default defineHook({
  events: {
    async "usage.recorded"({ data }, ctx) {
      const caller = ctx.session.auth.current;
      if (caller?.authenticator !== "slack" || caller.attributes.via || !caller.principalId || caller.principalId === "unknown") return;
      try {
        const { recordSpend } = await import("../lib/models/quota.js");
        await recordSpend(caller.principalId, data.usage.costUsd ?? 0);
      } catch (error) {
        console.error("quota_record_failed", error);
      }
    },
  },
});
