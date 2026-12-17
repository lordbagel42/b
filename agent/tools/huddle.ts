import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

// Joins Slack huddles as a real participant. A bot user can't, so this uses a Slack user account's
// browser session: SLACK_XOXC (token) and SLACK_XOXD (the `d` cookie), saved with the credentials
// tool for the Slack host below. b calls Slack's client API itself, so the pair only ever goes to
// Slack; the Satellite running huddle/bridge.mjs gets just the Chime meeting to join, and streams the
// audio to the voice socket (agent/channels/voice-stream.ts, device=huddle).

const SLACK = process.env.B_SLACK_CLIENT_HOST ?? "hackclub.enterprise.slack.com";
const BRIDGE = "http://127.0.0.1:8791";

async function slackClient(method: string, fields: Record<string, string>, signal: AbortSignal) {
  const { hostAllowed, loadCredentials } = await import("../lib/atlas/credentials.js");
  const creds = await loadCredentials(["SLACK_XOXC", "SLACK_XOXD"]);
  for (const c of creds.values()) {
    if (!hostAllowed(SLACK, c.hosts)) throw new Error(`${c.name} isn't approved for ${SLACK}; it may only go to ${c.hosts.join(", ")}.`);
  }
  const form = new FormData();
  for (const [k, v] of Object.entries({ ...fields, token: creds.get("SLACK_XOXC")!.value })) form.append(k, v);
  const res = await fetch(`https://${SLACK}/api/${method}`, {
    method: "POST",
    body: form,
    headers: { cookie: `d=${creds.get("SLACK_XOXD")!.value}` },
    signal,
  });
  return (await res.json()) as { ok: boolean; error?: string; [k: string]: unknown };
}

const huddle = defineTool({
  description:
    "Join, leave, or list Slack huddles, as a real participant: you hear everyone and talk out loud, like a phone call. " +
    "In a huddle you answer only when someone says your name, and only your owner's voice runs as your owner. " +
    "Joining uses your Slack user account (credentials SLACK_XOXC and SLACK_XOXD) and a Satellite running the huddle bridge. " +
    "The account must be in the channel.",
  // All required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["join", "leave", "status"]),
    channel: z.string().describe('The channel ID (C…, G…, or D…) whose huddle to join or leave, or "" for status.'),
    satellite: z.string().describe('The Satellite running the bridge, or "" for the default.'),
  }),
  label: { start: ({ action, channel }) => (action === "status" ? "Checking huddles" : `${action === "join" ? "Joining" : "Leaving"} the huddle in ${channel}`) },
  async execute({ action, channel, satellite }, ctx) {
    const { callSatellite, getSatellite } = await import("../lib/satellites/satellites.js");
    const name = satellite.trim() || process.env.B_HUDDLE_SATELLITE || "nest";
    const sat = await getSatellite(name);
    if (!sat || sat.status !== "paired") return { error: `There's no paired Satellite named ${name}.` };
    const bridge = async (path: string, body?: unknown) => {
      const res = await callSatellite(sat, "/v1/fetch", {
        body: { url: `${BRIDGE}${path}`, method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) },
        signal: ctx.abortSignal,
      });
      if (!res.ok) throw new Error(`Satellite ${name} answered ${res.status}`);
      const proxied = (await res.json()) as { status: number; body: string; error?: string };
      if (proxied.error) throw new Error(`The huddle bridge on ${name} isn't reachable: ${proxied.error}`);
      return { status: proxied.status, ...(JSON.parse(proxied.body) as Record<string, unknown>) };
    };

    try {
      if (action === "status") return await bridge("/status");
      if (!/^[CGD][A-Z0-9]+$/.test(channel)) return { error: `${channel} isn't a channel ID like C0123ABC.` };
      if (action === "leave") return await bridge("/leave", { channel });

      const fields = { channel_id: channel, regions: "us-east-2" };
      const check = await slackClient("rooms.canJoinHuddle", fields, ctx.abortSignal);
      if (!check.ok) return { error: `Slack says the account can't join a huddle in ${channel}: ${check.error ?? "not allowed"}. It may need inviting to the channel.` };
      const joined = await slackClient("rooms.join", { ...fields, multidevice: "true" }, ctx.abortSignal);
      const call = joined.call as { free_willy?: { meeting?: unknown; attendee?: unknown } } | undefined;
      if (!joined.ok || !call?.free_willy?.meeting) return { error: `rooms.join failed: ${joined.error ?? "no meeting in the reply"}` };
      const result = await bridge("/join", { channel, meeting: call.free_willy.meeting, attendee: call.free_willy.attendee });
      return { ...result, thread_ts: (joined.huddle as { thread_root_ts?: string } | undefined)?.thread_root_ts };
    } catch (error) {
      return { error: (error as Error).message };
    }
  },
});

export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? huddle : null));
