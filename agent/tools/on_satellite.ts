import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

const on_satellite = defineWorkflowTool({
  description: `Start a background helper that works on one of your Satellites as root, with its shell, files, and network. Use it to run commands, install or debug things, inspect the local network, or do any job that needs a real machine. Give it the full task, since it can't see this conversation. Start several at once for parallel work. The result arrives when the helper finishes.

While it works, check what it's doing with satellite_activity. To steer a running helper, such as "skip that step" or an answer to something it needs, call on_satellite again with its taskId and put the guidance in task; it joins the helper's current work. After a helper finishes, calling with its taskId sends it a follow-up job with everything it already knows.`,
  inputSchema: z.object({
    satellite: z.string().describe("The Satellite's name. Ignored when you pass a taskId."),
    task: z.string().min(1).describe("The full job for a new helper, or guidance or a follow-up for an existing one."),
  }),
  availableInSubagents: false,
  async serve(receive, ctx) {
    "use workflow";
    const first = await receive();
    const sat = await bindSatellite(first.input.satellite, first.callId);
    if ("error" in sat) return sat;
    const helper = ctx.agent("satellite");
    let response = await helper.send(`Satellite: ${sat.name} (${sat.summary})\n\n${first.input.task}`, {
      signal: first.abortSignal,
    });
    let next = receive();
    for (;;) {
      // Whichever comes first: the helper finishes its turn, or b sends more by taskId.
      const event = await Promise.race([
        response.result().then((result) => ({ kind: "done" as const, result })),
        next.then((call) => ({ kind: "call" as const, call })),
      ]);
      if (event.kind === "call") {
        // Steers the running turn, so guidance lands mid-work instead of after it.
        response = await helper.send(`Guidance from b while you work: ${event.call.input.task}`, {
          signal: event.call.abortSignal,
        });
        next = receive();
        continue;
      }
      const result = helperResult(sat.name, event.result);
      ctx.reply(result);
      if (result.status === "cancelled") return result;
      // Idle until b sends a follow-up job to the same helper.
      const call = await next;
      response = await helper.send(`Follow-up from b: ${call.input.task}`, { signal: call.abortSignal });
      next = receive();
    }
  },
});

const MAX_REPLY = 20_000;

// Keeps a failed helper's reason, and caps the reply so a huge one (such as base64 of a file) can't sink the result.
function helperResult(
  satellite: string,
  { status, reply, error }: { status: string; reply?: string | null; error?: { message: string } },
) {
  const text = reply ?? "";
  return {
    satellite,
    status,
    ...(error && { error: error.message }),
    reply:
      text.length > MAX_REPLY
        ? `${text.slice(0, MAX_REPLY)}\n[reply cut at 20 KB of ${Math.round(text.length / 1000)} KB; ask the helper to save large output to a file and read it with satellite_exec]`
        : text,
  };
}

async function bindSatellite(name: string, callId: string) {
  "use step";
  const { bindCall, getSatellite, pingSatellite } = await import("../lib/satellites.js");
  const sat = await getSatellite(name);
  if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${name}.` };
  const info = await pingSatellite(sat);
  if (!info) return { error: `Satellite ${name} is offline.` };
  await bindCall(callId, sat.id);
  const summary = [`${info.hostname}, ${info.arch}`, info.docker && "docker", ...info.labels].filter(Boolean).join(", ");
  return { name: sat.name, summary };
}

// Only the owner's sessions can use Satellites.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? on_satellite : null));
