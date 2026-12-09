import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const MAX_BYTES = 25 * 1024 * 1024;

const post_file = defineTool({
  description: `Upload a file, such as a screenshot, image, log, or PDF, into the current chat as an attachment: a Slack thread, or an iMessage chat (WhatsApp can't take files). Take it from a path on one of your Satellites (set satellite and path), from an https URL, or from a file you saved with save_file (set saved). Images show inline. Add a short comment to go with it. Files up to 25 MB.`,
  inputSchema: z.object({
    satellite: z.string().optional().describe("Satellite name, when the file is on a Satellite."),
    path: z.string().optional().describe("Absolute path of the file on that Satellite."),
    saved: z.string().optional().describe("Name of a file you saved with save_file, such as avatars/b.png."),
    url: z.string().url().optional().describe("An https URL to download the file from, instead of a Satellite path."),
    filename: z.string().optional().describe("Name to show with the file. Defaults to the source's name."),
    comment: z.string().optional().describe("A short message posted with the file, in markdown."),
  }),
  availableInSubagents: false,
  label: { start: () => "Uploading a file" },
  async execute({ satellite, path, saved, url, filename, comment }, ctx) {
    const { slackBot, slackThreadId } = await import("../lib/slack-bot.js");
    const photon = ctx.channel?.metadata as { adapterName?: string | null; threadId?: string | null } | undefined;
    const photonThreadId = photon?.adapterName === "photon" ? photon.threadId : null;
    const threadId = photonThreadId ?? (await slackThreadId(ctx.channel?.metadata));
    if (!threadId) return { posted: false, error: "Files only post into chat threads." };

    let bytes: Buffer;
    let name: string;
    if (satellite && path) {
      const { callSatellite, getSatellite } = await import("../lib/satellites.js");
      const sat = await getSatellite(satellite);
      if (!sat || sat.status !== "paired") return { posted: false, error: `There's no paired Satellite named ${satellite}.` };
      const res = await callSatellite(sat, "/v1/files/read", { body: { path }, signal: ctx.abortSignal });
      if (res.status === 404) return { posted: false, error: `${path} doesn't exist on ${satellite}.` };
      if (!res.ok) return { posted: false, error: `Satellite ${satellite} answered ${res.status}: ${(await res.text()).slice(0, 300)}` };
      bytes = Buffer.from(await res.arrayBuffer());
      name = path.split("/").pop() || "file";
    } else if (saved) {
      const { readBytes } = await import("../lib/memory-repo.js");
      const savedPath = `files/${saved.replace(/^\/*(files\/)?/, "")}`;
      const found = await readBytes(savedPath, ctx.abortSignal);
      if (!found) return { posted: false, error: `Nothing is saved at ${savedPath}.` };
      bytes = found;
      name = savedPath.split("/").pop() || "file";
    } else if (url) {
      if (!url.startsWith("https://")) return { posted: false, error: "Only https URLs. For a file on your network, use a Satellite path." };
      const res = await fetch(url, { signal: ctx.abortSignal });
      if (!res.ok) return { posted: false, error: `Downloading ${url} failed with ${res.status}.` };
      bytes = Buffer.from(await res.arrayBuffer());
      name = new URL(url).pathname.split("/").pop() || "file";
    } else {
      return { posted: false, error: "Give a satellite and path, a saved file, or a url." };
    }
    if (bytes.length > MAX_BYTES) return { posted: false, error: `The file is ${Math.round(bytes.length / 1e6)} MB; the limit is 25 MB.` };

    if (photonThreadId) {
      // iMessage takes files; Photon refuses them on personal WhatsApp. The file goes first, so a
      // refusal doesn't leave the comment posted on its own.
      const { bot } = await import("../channels/whatsapp.js");
      await bot.initialize();
      const thread = bot.thread(photonThreadId);
      try {
        const message = await thread.post({ markdown: "", files: [{ data: bytes, filename: filename ?? name }] });
        if (comment) await thread.post({ markdown: comment });
        return { posted: true, messageId: message.id, filename: filename ?? name, bytes: bytes.length };
      } catch (error) {
        const { isNotImplemented } = await import("eve/channels/chat-sdk");
        if (!isNotImplemented(error)) throw error;
        return { posted: false, error: "This chat can't take files (Photon refuses them on WhatsApp). Share a link instead." };
      }
    }

    const bot = await slackBot();
    const message = await bot.thread(threadId).post({
      markdown: comment ?? "",
      files: [{ data: bytes, filename: filename ?? name }],
    });
    return { posted: true, messageId: message.id, filename: filename ?? name, bytes: bytes.length };
  },
});

// Owner-only: it reads Satellites and fetches URLs from b's servers.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? post_file : null));
