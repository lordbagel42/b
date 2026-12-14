import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";

// Every argument is required: DeepSeek leaves optional fields out.
const credentials = defineTool({
  description:
    "Manage the credentials (API tokens, passwords, keys) you use for your owner. You never see a value: use one by name with credential_fetch, " +
    "or as an environment variable in satellite_exec. " +
    "request makes a one-time page where your owner types the value and confirms which hosts it may go to; send them its link in a private chat " +
    "with them, never a shared thread, and you get a message once they save it. Requesting an existing name replaces it. " +
    "Never ask anyone to paste a secret into chat. " +
    "import stores a secret you already hold (one you generated or were given by an API) from a file in your sandbox, then deletes the file; " +
    "write the value to a file without printing it, and never put it in chat. import won't replace an existing credential: delete it first. " +
    "list shows names, hosts, and when each was last used; delete removes one. " +
    "no_approval lets delegates use this credential for credential_fetch writes and satellite_exec commands. " +
    "Use it only when your owner explicitly requests delegated access. require_approval revokes that access. Neither changes direct owner requests.",
  inputSchema: z.object({
    action: z.enum(["list", "request", "import", "delete", "no_approval", "require_approval"]),
    name: z.string().describe('Upper-case name, also its environment variable name, such as "GITHUB_TOKEN". Pass "" when listing.'),
    description: z.string().max(300).describe('What it is and what it\'s for, shown to your owner on the page. Pass "" unless requesting.'),
    hosts: z
      .array(z.string())
      .max(10)
      .describe(
        'Hostnames it may be sent to, such as ["api.github.com"] or ["*.example.com"] or a LAN IP. Pass [] unless requesting or importing.',
      ),
    path: z.string().describe('import only: the sandbox file holding the value, such as "/tmp/key.txt". Pass "" otherwise.'),
  }),
  availableInSubagents: false,
  // Only the owner can delete credentials or change delegated access.
  approval: ownerApproval((ctx) => !["delete", "no_approval", "require_approval"].includes(String(ctx.toolInput?.action))),
  label: {
    start: ({ action, name }) =>
      action === "list"
        ? "Checking credentials"
        : `${{ request: "Requesting", import: "Storing", delete: "Deleting", no_approval: "Freeing", require_approval: "Gating" }[action]} ${name}`,
  },
  async execute({ action, name, description, hosts, path }, ctx) {
    const store = await import("../lib/credentials.js");
    if (action === "list") return { credentials: await store.listCredentials() };
    // An event or a coding agent could be steered into swapping a credential's hosts or value.
    // On a call, credential pages go to their phone by text.
    const via = ctx.session.auth.current?.attributes.via;
    // A request for a new one is safe from anywhere: the owner reads the page, hosts included, and types
    // the value themselves. Replacing, importing, or deleting still needs them in the conversation.
    const newRequest = action === "request" && !(await store.listCredentials()).some((c) => c.name === name);
    if (via && via !== "voice" && !newRequest) {
      return {
        error:
          "From an event or a coding agent you can only request a new credential; replacing, importing, or deleting one needs your owner on Slack or WhatsApp.",
      };
    }
    if (!store.validName(name))
      return { error: "Use an upper-case name of letters, digits, and underscores, such as GITHUB_TOKEN, other than PATH, HOME, or USER." };
    if (action === "delete") return (await store.deleteCredential(name)) ? { deleted: name } : { error: `No credential named ${name}.` };
    if (action === "no_approval" || action === "require_approval") {
      const on = action === "no_approval";
      return (await store.setNoApproval(name, on)) ? { name, noApproval: on } : { error: `No credential named ${name}.` };
    }

    const normalized = hosts.map(store.normalizeHost);
    if (!normalized.length || normalized.includes(null)) {
      return { error: "List at least one host it may be sent to, as a bare hostname, IP, or *.domain.tld, without scheme, path, or port." };
    }
    if (!description.trim()) return { error: "Say what the credential is for; your owner sees it on the page." };
    const existing = (await store.listCredentials()).find((c) => c.name === name);

    if (action === "import") {
      if (existing) return { error: `${name} already exists. Delete it first only if your owner asked to replace it, then import.` };
      if (!path.trim().startsWith("/")) return { error: "Pass the absolute sandbox path of the file holding the value." };
      const sandbox = await ctx.getSandbox();
      const value = (await sandbox.readTextFile({ path: path.trim(), signal: ctx.abortSignal }))?.trim();
      if (!value) return { error: `${path} doesn't exist or is empty.` };
      await store.saveCredential({ name, description: description.trim(), hosts: normalized as string[], value });
      // The stored copy is now the only one; the plaintext file goes.
      await Promise.resolve(sandbox.run({ command: `rm -f -- '${path.trim().replaceAll("'", "'\\''")}'` })).catch(() => undefined);
      return { stored: name, hosts: normalized, length: value.length, fileDeleted: path.trim() };
    }
    const { createPage, closePage, openCredentialPages, setNotice } = await import("../lib/pages.js");
    const { postNotice, resolveNotice } = await import("../lib/credential-notice.js");
    // A newer request replaces any open page for the same name, and its posted line says so.
    for (const old of await openCredentialPages(name)) {
      if (await closePage(old.id)) await resolveNotice(old.id, "replaced", old.notice);
    }
    const id = await createPage({
      sessionId: ctx.session.id,
      auth: ctx.session.auth.current,
      title: `Save ${name} for b`,
      elements: [
        { type: "text", text: description.trim() },
        { type: "field", label: "Sent only to", value: (normalized as string[]).join(", ") },
        ...(existing
          ? [
              {
                type: "text" as const,
                text: `This replaces the saved ${name}, which goes to ${existing.hosts.join(", ")}.`,
                style: "bold" as const,
              },
            ]
          : []),
        { type: "secret", id: "value", label: "Value", credential: name, description: description.trim(), hosts: normalized as string[] },
        { type: "text", text: "It's encrypted when saved. b can use it but never sees it.", style: "muted" },
        { type: "button", id: "save", label: "Save", style: "primary" },
      ],
      once: true,
      hours: 24,
    });
    const base = process.env.B_PUBLIC_URL ?? "https://b.raygen.dev";
    const url = `${base}/eve/v1/p/${id}`;
    // Posted here by the tool, with a pending line that's edited when the page is saved, replaced, or
    // expires, so your owner sees its state in the message itself.
    const { currentChat } = await import("../lib/outbound.js");
    const here = await currentChat(ctx.session.auth.current, ctx.channel?.metadata).catch(() => null);
    const notice = here ? await postNotice(here.app, here.threadId, name, url).catch(() => null) : null;
    if (notice) {
      await setNotice(id, notice);
      return {
        posted: true,
        expiresInHours: 24,
        note: "The link is already posted in this chat with a pending line that updates itself when they save. Don't post the link again; you get a turn when it's saved.",
      };
    }
    return {
      url,
      expiresInHours: 24,
      note: "Not posted anywhere yet: send this link to your owner (send_message). Its state won't update in that message.",
    };
  },
});

// Credentials are the owner's, so only their turns get the tool.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? credentials : null));
