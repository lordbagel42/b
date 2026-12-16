import type { ChannelEvents } from "eve/channels";

// Approvals, choices, and sign-ins a call can't show are texted to the owner (lib/voice/call-handoff.ts).
// Both voice channels use this, because each owns sessions: the socket (channels/voice-stream.ts) a
// live call's, and the sweep (channels/voice.ts) the one it starts when a call's own session is gone.
export const callEvents: ChannelEvents = {
  "interaction.opened"(event, ctx) {
    ctx.waitUntil(
      import("./call-handoff.js")
        .then(({ handOff }) => handOff(ctx.session.id, event.data))
        .catch((error) => console.error("call handoff failed", error)),
    );
  },
};
