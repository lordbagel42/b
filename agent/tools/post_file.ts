import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { APPS } from "../lib/outbound";

const MAX_BYTES = 25 * 1024 * 1024;

const post_file = defineTool({
  description:
    "Send a file, such as a screenshot, image, log, or PDF, into this chat or to anyone on Slack, WhatsApp, iMessage, or SMS. " +
    "Take it from a path on one of your Satellites, a file in your file storage (any file someone sent you is there), or an https URL. Images show inline. " +
    "Where an app can't take attachments (WhatsApp, SMS), the file goes as a download link you host for a week. Files up to 25 MB.",
  // All required: DeepSeek drops optional arguments. Pass "" for the ones that don't apply.
  inputSchema: z.object({
    source: z.enum(["satellite", "saved", "url"]).describe("Where the file is."),
    location: z.string().min(1).describe("The absolute path on the Satellite, the file storage path (such as inbox/2026-12-09/a84c7d993f-photo.png), or the https URL."),
    satellite: z.string().describe("Satellite name when source is satellite, else \"\"."),
    filename: z.string().describe("Name to show with the file, or \"\" for the source's name."),
    comment: z.string().describe("A short message to go with it, in markdown, or \"\"."),
    app: z.enum(["current", ...APPS]).describe("\"current\" for the app this conversation is on, or another app."),
    to: z.string().describe("\"\" to post into this chat (with app current), or yourself/your owner on another app; else a recipient like send_message's `to`."),
  }),
  availableInSubagents: false,
  label: { start: () => "Sending a file" },
  async execute({ source, location, satellite, filename, comment, app, to }, ctx) {
    let bytes: Buffer;
    let name: string;
    if (source === "satellite") {
      const { callSatellite, getSatellite } = await import("../lib/satellites.js");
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
    let destination: { app: (typeof APPS)[number]; threadId: string };
    if (app === "current" && !to.trim()) {
      // This chat: the Photon thread, or the Slack thread b is answering in.
      const meta = ctx.channel?.metadata as { adapterName?: string | null; threadId?: string | null } | undefined;
      const photonApp = APPS.find((a) => a === ctx.session.auth.current?.authenticator);
      if (meta?.adapterName === "photon" && meta.threadId && photonApp) destination = { app: photonApp, threadId: meta.threadId };
      else if (ctx.session.auth.current?.authenticator === "sms") destination = { app: "sms", threadId: ctx.session.auth.current.principalId };
      else {
        const { slackThreadId } = await import("../lib/slack-bot.js");
        const threadId = await slackThreadId(ctx.channel?.metadata);
        if (!threadId) return { posted: false, error: "This conversation isn't a chat; name an app and recipient." };
        destination = { app: "slack", threadId };
      }
    } else {
      const resolved = await outbound.resolve(ctx.session.auth.current, app, to);
      if ("error" in resolved) return { posted: false, error: resolved.error };
      destination = resolved;
    }
    const file = { data: bytes, filename: filename || name };
    const { messageId, linked } = await outbound.post(destination.app, destination.threadId, comment, [file]);
    return { posted: true, app: destination.app, messageId, filename: file.filename, bytes: bytes.length, ...(linked && { sentAs: "download link" }) };
  },
});

// Owner-only: it reads Satellites and fetches URLs from b's servers.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? post_file : null));
