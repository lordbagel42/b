import { otel } from "eve/instrumentation/otel";

// eve's default trace policy records content only for a `public` audience, or in development
// (node_modules/eve/dist/src/shared/instrumentation-content.js, `shouldCaptureInstrumentationContent`).
// Almost everything b does is `private`: Slack DMs, WhatsApp, voice, MCP, background workers and
// schedules all have a private or unknown audience, so under the default their spans carry no
// prompts, replies or tool arguments, the session's derived title is dropped before it reaches
// Agent Runs (dist/src/instrumentation/content.js, the `session.started` case), Agent Runs shows
// the generic "Agent Session" title marked private, and Workflow deletes the stored payloads when
// the run ends (dist/src/execution/eve-workflow-attributes.js gates `$eve.is_trace_content_visible`
// on the same rule).
//
// The owner asked for everything stored (2026-12-11). An explicit decision sets
// `explicitContentAudience`, which overrides the audience-aware default for the audience it is
// evaluated against (dist/src/shared/trace-policy.js, `resolveTracePolicyDecision`), so inputs and
// outputs are captured for every audience. Destinations can still only narrow this.
//
// What this makes visible: the conversation itself, in the owner's own Vercel project's Agent Runs
// and traces, to anyone with access to that Vercel project or team. Nothing is published publicly,
// and the run title stays inside the project's observability view.
export default otel({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
});
