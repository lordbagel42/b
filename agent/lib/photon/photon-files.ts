// Files on a Photon chat: upload each one and send it as a real attachment, so a photo arrives as a
// photo instead of a link. The channel has the last word: a file it won't take goes as the hosted
// link b has always used, and a file never costs the text its send.
import { sendAttachments, uploadAttachment } from "./photon.js";
import { sniff } from "../sniff.js";

type File = { data: Buffer; filename: string };

// Platforms that already refused an attachment, so the next file skips a doomed upload. A platform
// that says no once is remembered for this process, which costs at most one refused upload.
const refused = new Set<string>();

export type Delivery = {
  // The lines to add to the message, one per file that went as a link. Empty when every file went
  // as an attachment.
  markdown: string;
  // True when at least one file went as a link instead of an attachment.
  linked: boolean;
};

// What the file actually is. Photon refuses an upload with no type, and a file handed over by
// WhatsApp often has no extension, so the bytes decide first.
export function mediaType(data: Uint8Array, filename: string): string {
  const sniffed = sniff(data);
  if (sniffed) return sniffed.type;
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  return TYPES[ext] ?? "application/octet-stream";
}

const TYPES: Record<string, string> = {
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  svg: "image/svg+xml",
  webm: "video/webm",
  wav: "audio/wav",
  m4a: "audio/mp4",
};

/**
 * Sends `files` to a Photon chat, one message of attachments, and describes the ones the channel
 * won't take as hosted links, which `host` makes. Nothing here throws: a photo that can't go up is
 * a link, not a failed message.
 */
export async function deliverFiles(
  spaceId: string,
  senderId: string,
  files: File[],
  options: { platform?: string; host?: (bytes: Buffer, name: string) => Promise<string> } = {},
): Promise<Delivery> {
  if (!files.length || !spaceId || !senderId) return { markdown: "", linked: false };
  const host = options.host ?? (async (bytes: Buffer, name: string) => (await import("./hosted-files.js")).hostFile(bytes, name));
  const platform = options.platform;
  const uploads: { file: File; id: string }[] = [];
  const links: string[] = [];

  for (const file of files) {
    if (platform && refused.has(platform)) {
      const line = await link(file, host);
      if (line) links.push(line);
      continue;
    }
    try {
      uploads.push({ file, id: await uploadAttachment(file.data, file.filename, mediaType(file.data, file.filename)) });
    } catch (error) {
      console.warn("photon attachment upload failed, sending a link instead", {
        filename: file.filename,
        error: String(error).slice(0, 200),
      });
      const line = await link(file, host);
      if (line) links.push(line);
    }
  }

  if (uploads.length) {
    try {
      await sendAttachments(
        spaceId,
        senderId,
        uploads.map((upload) => upload.id),
      );
    } catch (error) {
      // A channel that takes the upload but not the attachment message lands here, as WhatsApp does
      // in b's own testing. Every file in that message goes as a link.
      if (platform) refused.add(platform);
      console.warn("photon refused the attachment message, sending links instead", { platform, error: String(error).slice(0, 200) });
      for (const upload of uploads) {
        const line = await link(upload.file, host);
        if (line) links.push(line);
      }
    }
  }

  return { markdown: links.join("\n"), linked: links.length > 0 };
}

async function link(file: File, host: (bytes: Buffer, name: string) => Promise<string>) {
  try {
    return `${file.filename}: ${await host(file.data, file.filename)}`;
  } catch (error) {
    // Hosting is the last resort, so there is nowhere left to put the file. The text still goes.
    console.warn("hosting the file failed, dropping it from the message", { filename: file.filename, error: String(error).slice(0, 200) });
    return "";
  }
}
