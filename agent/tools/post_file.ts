import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { APPS } from "../lib/outbound.js";
import { slackThreadTarget } from "../lib/slack/slack-thread.js";

const MAX_BYTES = 25 * 1024 * 1024;

const post_file = defineTool({
  description:
    "Send a file, such as a screenshot, image, log, or PDF, into this chat or to anyone on Slack, WhatsApp, iMessage, or SMS. " +
    "Take it from a path on one of your Satellites, a file in your file storage (any file someone sent you is there), or an https URL. Images show inline. " +
    "Where an app can't take attachments (WhatsApp, SMS), the file goes as a download link you host for a week. Files up to 25 MB. " +
    "On Slack the comment and the file arrive as two messages. Pass thread_ts (a thread's root ts, from slack_read or a message link) with a channel ID in `to` to put the file inside that thread; with \"\" it goes to the channel top level.",
  // All required: DeepSeek drops optional arguments. Pass "" for the ones that don't apply.
  inputSchema: z.object({
    source: z.enum(["satellite", "saved", "url"]).describe("Where the file is."),
    location: z.string().min(1).describe("The absolute path on the Satellite, the file storage path (such as inbox/2026-12-09/a84c7d993f-photo.png), or the https URL."),
    satellite: z.string().describe("Satellite name when source is satellite, else \"\"."),
    filename: z.string().describe("Name to show with the file, or \"\" for the source's name."),
    comment: z.string().describe("A short message to go with it, in markdown, or \"\"."),
    app: z.enum(["current", ...APPS]).describe("\"current\" for the app this conversation is on, or another app."),
    to: z.string().describe("\"\" to post into this chat (with app current), or yourself/your owner on another app; else a recipient like send_message's `to`."),
    thread_ts: z.string().describe('Slack only: the root ts of a thread to put the file in, such as "1796933117.245189", or "" for the channel top level. Needs a channel ID in `to`.'),
  }),
  availableInSubagents: false,
  label: { start: () => "Sending a file" },
  async execute({ source, location, satellite, filename, comment, app, to, thread_ts }, ctx) {
    let bytes: Buffer;
    let name: string;
    if (source === "satellite") {
      const { callSatellite, getSatellite } = await import("../lib/satellites/satellites.js");
      const sat = await getSatellite(satellite);
      if (!sat || sat.status !== "paired") return { posted: false, error: `There's no paired Satellite named ${satellite}.` };
      const res = await callSatellite(sat, "/v1/files/read", { body: { path: location }, signal: ctx.abortSignal });
      if (res.status === 404) return { posted: false, error: `${location} doesn't exist on ${satellite}.` };
      if (!res.ok) return { posted: false, error: `Satellite ${satellite} answered ${res.status}: ${(await res.text()).slice(0, 300)}` };
      bytes = Buffer.from(await res.arrayBuffer());
      name = location.split("/").pop() || "file";
    } else if (source === "saved") {
      const { get } = await import("@vercel/blob");
      const found = await get(location, { access: "private", useCache: false, abortSignal: ctx.abortSignal });
      if (!found || found.statusCode !== 200) return { posted: false, error: `${location} isn't in your file storage. List it with files__list.` };
      bytes = Buffer.from(await new Response(found.stream).arrayBuffer());
      name = location.split("/").pop() || "file";
    } else {
      if (!location.startsWith("https://")) return { posted: false, error: "Only https URLs. For a file on your network, use a Satellite path." };
      const res = await fetch(location, { signal: ctx.abortSignal });
      if (!res.ok) return { posted: false, error: `Downloading ${location} failed with ${res.status}.` };
      bytes = Buffer.from(await res.arrayBuffer());
      name = new URL(location).pathname.split("/").pop() || "file";
    }
    if (bytes.length > MAX_BYTES) return { posted: false, error: `The file is ${Math.round(bytes.length / 1e6)} MB; the limit is 25 MB.` };

    const outbound = await import("../lib/outbound.js");
    const thread = thread_ts.trim();
    let destination: { app: (typeof APPS)[number]; threadId: string };
    if (app === "current" && !to.trim()) {
      const here = await outbound.currentChat(ctx.session.auth.current, ctx.channel?.metadata);
      if (!here) return { posted: false, error: "This conversation isn't a chat; name an app and recipient (and a thread_ts if it's a Slack thread)." };
      // Replies already go to this conversation's own thread, so a thread_ts here could only be a
      // second guess at the same thing.
      if (thread) return { posted: false, error: "This file already goes to this conversation's thread; leave thread_ts empty. To put it in a different thread, name the Slack channel in `to`. Nothing was sent." };
      destination = here;
    } else {
      const resolved = await outbound.resolve(ctx.session.auth.current, app, to);
      if ("error" in resolved) return { posted: false, error: resolved.error };
      destination = resolved;
      if (thread) {
        const target = slackThreadTarget(resolved.to, thread);
        if ("error" in target) return { posted: false, error: target.error };
        destination = { app: resolved.app, threadId: target.threadId };
      }
    }
    const file = { data: bytes, filename: filename || name };
    const { messageId, linked } = await outbound.post(destination.app, destination.threadId, comment, [file], "", "post_file");
    return { posted: true, app: destination.app, messageId, filename: file.filename, bytes: bytes.length, ...(linked && { sentAs: "download link" }) };
  },
});

// Owner-only: it reads Satellites and fetches URLs from b's servers.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? post_file : null));
