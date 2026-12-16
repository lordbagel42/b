import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    async "interaction.opened"({ data }, ctx) {
      const { isOwner } = await import("../lib/owner.js");
      const caller = ctx.session.auth.current;
      if (!caller || !isOwner(caller) || caller.authenticator === "sms" || (caller.attributes.via && caller.attributes.via !== "voice"))
        return;
      const { recordInteraction } = await import("../lib/routines/commitments.js");
      await recordInteraction(ctx.session.id, data.interactionId, data.request.kind, ctx.now);
    },
    async "interaction.settled"({ data }, ctx) {
      const { recordInteraction } = await import("../lib/routines/commitments.js");
      await recordInteraction(ctx.session.id, data.interactionId, null, ctx.now);
    },
  },
});
