import { defineChannel, POST } from "eve/channels";

// Learning from finished turns, off the conversation's path (lib/abilities/learn-queue.ts). It needs no
// secret: it only processes turns this deployment queued, each once, so a stranger calling it can at
// most make one finish a little sooner.
export default defineChannel({
  routes: [
    POST("/eve/v1/learn", async (_request, { waitUntil }) => {
      const { drain } = await import("../lib/abilities/learn-queue.js");
      waitUntil(drain().catch((error) => console.error("learning queue failed", error)));
      return Response.json({ accepted: true }, { status: 202 });
    }),
  ],
});
