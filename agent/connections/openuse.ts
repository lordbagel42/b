import { defineMcpClientConnection } from "eve/connections";
import { offloadContent } from "eve/tools";

// openuse (https://openuse.sh) lets an agent see and drive my owner's Mac: desktop apps through
// macOS's accessibility tree, plus a dedicated Chrome profile with their existing sessions. The Mac
// app holds one outbound WebSocket to this relay, so nothing listens on their machine and no tunnel is
// needed — the relay forwards my calls down that socket.
//
// Connections are the right layer here, not Executor: this is a primitive with a bearer key, the same
// shape as firecrawl.ts. Executor would add a hop for no benefit.
//
// Two things to keep in mind when using these tools:
//   - This acts with their authority on their own machine. They can see it happening (a visible ring and a
//     labelled cursor that my screenshots don't include) and Cmd+Shift+Esc stops it instantly.
//   - Anything destructive or surprising on their Mac deserves a question first, not a confident click.
//     Their screen is not my sandbox.
export default defineMcpClientConnection({
  url: "https://openuse.sh/mcp",
  description:
    "openuse: see and drive my owner's Mac: desktop apps, screen, keyboard and mouse via the macOS " +
    "accessibility tree, plus a dedicated Chrome profile with their signed-in sessions.",
  instanceKey: "openuse",
  protocolVersionDiscovery: false,
  auth: {
    getToken: async () => {
      // The stored credential is tried when the env var is unset, and only if its approved hosts cover
      // this URL — which is what lets b set itself up with credentials import and no human pasting a
      // key into a dashboard. Reaching the relay through credential_fetch instead would work, but it
      // stops for approval on every POST, which is every tool call.
      const { connectionToken } = await import("../lib/atlas/credentials.js");
      return connectionToken("OPEN_USE_KEY", "https://openuse.sh/mcp");
    },
  },
  // Snapshots and screenshots are large and frequent, so long results go to a file rather than
  // straight into the model's context.
  toolCall: { toModelOutput: offloadContent() },
});
