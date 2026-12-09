import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

const MAX_BYTES = 25 * 1024 * 1024;

const save_file = defineTool({
  description:
    "Save a file from your sandbox, such as an image someone sent you (attachments live under /workspace/.eve/attachments/ and vanish with the conversation), " +
    "so it lasts. It's committed to your memory repo under files/, byte for byte. Later, post it back into a chat with post_file's `saved` " +
    "or bring it into a sandbox with `restore`. Note what you saved and why in memory, too.",
  inputSchema: z.object({
    path: z.string().describe("Absolute sandbox path of the file to save, or with restore, where to write it."),
    name: z.string().describe("Where under files/ to keep it, such as avatars/b.png."),
    restore: z.boolean().optional().describe("Copy files/NAME from memory into the sandbox at `path` instead of saving."),
  }),
  availableInSubagents: false,
  label: { start: ({ restore }) => (restore ? "Fetching a saved file" : "Saving a file") },
  async execute({ path, name, restore }, ctx) {
    const repo = await import("../lib/memory-repo.js");
    const saved = `files/${name.replace(/^\/*(files\/)?/, "")}`;
    const sandbox = await ctx.getSandbox();
    if (restore) {
      const bytes = await repo.readBytes(saved, ctx.abortSignal);
      if (!bytes) return { ok: false, error: `Nothing is saved at ${saved}.` };
      await sandbox.writeBinaryFile({ path, content: bytes, signal: ctx.abortSignal });
      return { ok: true, path, bytes: bytes.length };
    }
    const bytes = await sandbox.readBinaryFile({ path, signal: ctx.abortSignal });
    if (!bytes) return { ok: false, error: `${path} doesn't exist in your sandbox.` };
    if (bytes.length > MAX_BYTES) return { ok: false, error: `The file is ${Math.round(bytes.length / 1e6)} MB; the limit is 25 MB.` };
    const result = await repo.writeBytes(saved, bytes, `Save ${saved}`, ctx.abortSignal);
    return { ok: true, saved: result.path, bytes: bytes.length, commit: result.commit };
  },
});

// Owner-only, like memory writes: it commits to b's memory repo.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? save_file : null));
