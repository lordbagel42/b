import { createHash } from "node:crypto";
import { posix } from "node:path";
import { defineMemory, defineMemoryProvider } from "eve/memory";
import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import { isOwner } from "../lib/owner.js";
import { isVague, sniff } from "../lib/sniff.js";

// b's file storage: a private Vercel Blob store. Every file someone sends b lands here on its own,
// under inbox/<date>/, and b can keep anything else it wants. Nothing in the store is public; b
// shares one file at a time with a signed link that expires.

const access = "private" as const;
const MAX_BYTES = 100 * 1024 * 1024;
// What the model can see when b opens a file: the image and PDF formats eve sends providers as bytes.
const VISIBLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);
const MAX_VISIBLE_BYTES = 3 * 1024 * 1024;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function cleanName(name: string) {
  return (
    name
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(-120) || "file"
  );
}

async function store(pathname: string, bytes: Buffer, contentType: string | undefined, allowOverwrite: boolean, abortSignal?: AbortSignal) {
  const { put } = await import("@vercel/blob");
  const blob = await put(pathname, bytes, { access, contentType, addRandomSuffix: false, allowOverwrite, abortSignal });
  return { pathname: blob.pathname, bytes: bytes.length, contentType: blob.contentType };
}

type FilePart = { type: string; data?: unknown; image?: unknown; filename?: string; mediaType?: string };

// eve keeps an inbound file in the session sandbox and refers to it as eve-sandbox:?path=…; older
// or channel-specific parts may carry the bytes themselves.
async function bytesOf(part: FilePart, readSandbox: (path: string) => PromiseLike<Uint8Array | null>) {
  let data = part.type === "image" ? part.image : part.data;
  if (data && typeof data === "object" && "type" in data) {
    const tagged = data as { type: string; data?: unknown; url?: unknown };
    data = tagged.type === "data" ? tagged.data : tagged.type === "url" ? tagged.url : undefined;
  }
  if (data instanceof Uint8Array) return { bytes: Buffer.from(data) };
  if (data instanceof ArrayBuffer) return { bytes: Buffer.from(new Uint8Array(data)) };
  const text = data instanceof URL ? data.href : typeof data === "string" ? data : undefined;
  if (text === undefined) return null;
  if (text.startsWith("eve-sandbox:")) {
    const path = new URL(text).searchParams.get("path");
    if (!path) return null;
    const bytes = await readSandbox(path);
    return bytes ? { bytes: Buffer.from(bytes), name: posix.basename(path) } : null;
  }
  if (text.startsWith("data:")) {
    const comma = text.indexOf(",");
    return { bytes: Buffer.from(text.slice(comma + 1), text.slice(0, comma).endsWith(";base64") ? "base64" : "utf8") };
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(text)) return null;
  return { bytes: Buffer.from(text, "base64") };
}

const provider = defineMemoryProvider({
  recall: {
    // Saves the files that came with this turn's message and tells b where they went.
    async "turn.started"(ctx) {
      const parts = ctx.turn.input
        .filter((m) => m.role === "user" && Array.isArray(m.content))
        .flatMap((m) => m.content as FilePart[])
        .filter((p) => p.type === "file" || p.type === "image");
      if (!parts.length) return null;

      const day = new Date().toISOString().slice(0, 10);
      const lines = await Promise.all(
        parts.map(async (part) => {
          // eve sets filename to the file's sandbox path once it has stored it there.
          const shown = part.filename ? posix.basename(part.filename) : "a file";
          try {
            const found = await bytesOf(part, async (path) => (await ctx.getSandbox()).readBinaryFile({ path, signal: ctx.abortSignal }));
            if (!found) return `- ${shown}: not saved, eve didn't hand over its contents.`;
            let name = cleanName(part.filename ? posix.basename(part.filename) : (found.name ?? "file"));
            // Some platforms send files as application/octet-stream with no extension; read the bytes.
            const sniffed = isVague(part.mediaType) ? sniff(found.bytes) : undefined;
            const mediaType = sniffed?.type ?? part.mediaType;
            if (sniffed && !name.endsWith(`.${sniffed.ext}`)) name = `${name.replace(/\.[^.]*$/, "")}.${sniffed.ext}`;
            const hash = createHash("sha256").update(found.bytes).digest("hex").slice(0, 10);
            // The hash makes the path stable, so a retried turn rewrites the same blob.
            const saved = await store(`inbox/${day}/${hash}-${name}`, found.bytes, mediaType, true, ctx.abortSignal);
            return `- ${shown} (${mediaType ?? "unknown type"}, ${saved.bytes} bytes) → ${saved.pathname}`;
          } catch (error) {
            console.error("saving an inbound file failed", error);
            return `- ${shown}: not saved (${(error as Error).message})`;
          }
        }),
      );
      return {
        messages: [
          {
            content: `Files that came with this message, saved to your file storage:\n${lines.join("\n")}\nThey're private. These storage paths are the lasting copies: any /workspace/.eve/attachments path for them is a temporary sandbox copy that can disappear, so open them with files__open (copyTo puts one back in the sandbox), or make a public link with files__share.`,
          },
        ],
      };
    },
  },
  async tools(ctx) {
    // Files people send are often private, so only the owner's turns get these.
    if (!isOwner(ctx.session.auth.current)) return null;
    // All arguments are required, with "" for the ones that don't apply: DeepSeek drops optional ones.
    return {
      list: defineTool({
        description:
          "List files in your file storage, newest paths last. Files people sent you are under inbox/<date>/; use a prefix such as inbox/2026-12 to narrow it.",
        inputSchema: z.object({
          prefix: z.string().describe('Only paths starting with this, or "" for everything'),
          cursor: z.string().describe('A previous list\'s cursor for the next page, or ""'),
        }),
        async execute({ prefix, cursor }, call) {
          const { list } = await import("@vercel/blob");
          const result = await list({
            prefix: prefix || undefined,
            cursor: cursor || undefined,
            limit: 100,
            abortSignal: call.abortSignal,
          });
          return {
            files: result.blobs.map((b) => ({ pathname: b.pathname, bytes: b.size, uploadedAt: b.uploadedAt.toISOString() })),
            cursor: result.hasMore ? result.cursor : undefined,
          };
        },
      }),

      open: defineTool({
        description:
          "Open a file from your file storage. Images and PDFs come back so you can see them; text comes back as text. " +
          "Set copyTo to also write it into your sandbox, such as to run commands on it.",
        inputSchema: z.object({
          pathname: z.string().min(1),
          copyTo: z.string().describe('A sandbox path under /workspace/ to write the file to, or ""'),
        }),
        async execute({ pathname, copyTo }, call) {
          const { get } = await import("@vercel/blob");
          // Skip the CDN: it can serve a stale copy or a 404 for up to a minute after a file at that path changes.
          const result = await get(pathname, { access, useCache: false, abortSignal: call.abortSignal });
          if (!result || result.statusCode !== 200)
            throw new Error(`${pathname} isn't in your file storage. List it to find the right path.`);
          const bytes = Buffer.from(await new Response(result.stream).arrayBuffer());
          const stored = result.blob.contentType.split(";")[0]!.trim();
          const mediaType = (isVague(stored) && sniff(bytes)?.type) || stored;
          let copiedTo: string | undefined;
          if (copyTo) {
            copiedTo = posix.normalize(copyTo);
            if (!copiedTo.startsWith("/workspace/")) throw new Error("Only paths under /workspace/.");
            await (await call.getSandbox()).writeBinaryFile({ path: copiedTo, content: bytes, signal: call.abortSignal });
          }
          const base = { pathname, bytes: bytes.length, mediaType, copiedTo };
          if (VISIBLE.has(mediaType) && bytes.length <= MAX_VISIBLE_BYTES) return { ...base, base64: bytes.toString("base64") };
          if (!bytes.subarray(0, 8000).includes(0)) return { ...base, text: bytes.toString("utf8").slice(0, 60_000) };
          return { ...base, note: "Too big or not a format you can view. Share a link to hand it to another tool." };
        },
        toModelOutput(output) {
          if (!("base64" in output)) return toolOutput.json(output);
          return toolOutput.content([
            toolOutputPart.text(`${output.pathname} (${output.bytes} bytes)${output.copiedTo ? `, copied to ${output.copiedTo}` : ""}:`),
            toolOutputPart.file(output.base64, { mediaType: output.mediaType }),
          ]);
        },
      }),

      save: defineTool({
        description:
          "Save a file into your file storage: a file in your sandbox, such as something you made, a file at an https URL, or text. " +
          "Files people send come in on their own, so use this for anything else worth keeping.",
        inputSchema: z.object({
          pathname: z
            .string()
            .min(1)
            .describe("Where it goes, such as notes/trip-plan.md or screenshots/2026-12-09-dashboard.png. Keep the extension."),
          source: z.enum(["sandbox", "url", "text"]),
          content: z.string().max(1_000_000).describe("The sandbox path under /workspace/, the https URL, or the text itself"),
          replace: z.boolean().describe("Overwrite a file already at that path"),
        }),
        async execute({ pathname, source, content, replace }, call) {
          let bytes: Buffer;
          let contentType: string | undefined;
          if (source === "sandbox") {
            const path = posix.normalize(content);
            if (!path.startsWith("/workspace/")) throw new Error("Only files under /workspace/ can be saved.");
            const found = await (await call.getSandbox()).readBinaryFile({ path, signal: call.abortSignal });
            if (!found) throw new Error(`${path} doesn't exist in your sandbox.`);
            bytes = Buffer.from(found);
          } else if (source === "url") {
            if (!content.startsWith("https://")) throw new Error("Only https URLs.");
            const res = await fetch(content, { signal: call.abortSignal });
            if (!res.ok) throw new Error(`Downloading ${content} failed with HTTP ${res.status}.`);
            bytes = Buffer.from(await res.arrayBuffer());
            contentType = res.headers.get("content-type") ?? undefined;
          } else {
            bytes = Buffer.from(content, "utf8");
          }
          if (bytes.length > MAX_BYTES) throw new Error(`That's ${Math.round(bytes.length / 1e6)} MB; the limit is 100 MB.`);
          return store(pathname, bytes, contentType, replace, call.abortSignal);
        },
      }),

      share: defineTool({
        description:
          "Make a link anyone can open for one file, such as to post it, send it to someone, or hand it to another tool that takes a URL. The link expires; the file stays private.",
        inputSchema: z.object({
          pathname: z.string().min(1),
          hours: z.number().min(0.1).max(168).describe("How long the link works, up to 168 (7 days); 24 is a good default"),
        }),
        async execute({ pathname, hours }, call) {
          const { head, issueSignedToken, presignUrl } = await import("@vercel/blob");
          await head(pathname, { abortSignal: call.abortSignal }).catch(() => {
            throw new Error(`${pathname} isn't in your file storage. List it to find the right path.`);
          });
          const validUntil = Date.now() + Math.min(hours * 60 * 60 * 1000, WEEK_MS);
          const token = await issueSignedToken({ pathname, operations: ["get"], validUntil, abortSignal: call.abortSignal });
          const { presignedUrl } = await presignUrl(token, { operation: "get", pathname, access, validUntil });
          return { url: presignedUrl, expires: new Date(validUntil).toISOString() };
        },
      }),

      delete: defineTool({
        description: "Delete a file from your file storage for good.",
        inputSchema: z.object({ pathname: z.string().min(1) }),
        async execute({ pathname }, call) {
          const { del } = await import("@vercel/blob");
          await del(pathname, { abortSignal: call.abortSignal });
          return { deleted: pathname };
        },
      }),
    };
  },
});

// One store for b, shared across conversations like its notes.
export default defineMemory({
  description: "Your file storage.",
  provider,
  scope: "b",
});
