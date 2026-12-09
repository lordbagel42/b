import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { ownerApproval } from "../lib/owner.js";

// Every argument is required: DeepSeek leaves optional fields out.
const credentials = defineTool({
  description:
    "Manage the credentials (API tokens, passwords, keys) you use for your owner. You never see a value: use one by name with credential_fetch, " +
    "or as an environment variable in satellite_exec. " +
    "request makes a one-time page where your owner types the value and confirms which hosts it may go to; send him its link in a private chat " +
    "with him, never a shared thread, and you get a message once he saves it. Requesting an existing name replaces it. " +
    "Never ask anyone to paste a secret into chat. list shows names, hosts, and when each was last used; delete removes one.",
  inputSchema: z.object({
    action: z.enum(["list", "request", "delete"]),
    name: z.string().describe('Upper-case name, also its environment variable name, such as "GITHUB_TOKEN". Pass "" when listing.'),
    description: z.string().max(300).describe('What it is and what it\'s for, shown to your owner on the page. Pass "" unless requesting.'),
    hosts: z
      .array(z.string())
      .max(10)
      .describe('Hostnames it may be sent to, such as ["api.github.com"] or ["*.example.com"] or a LAN IP. Pass [] unless requesting.'),
  }),
  availableInSubagents: false,
  // Deleting asks the owner; request and list don't, since he still has to type the value himself.
  approval: ownerApproval((ctx) => ctx.toolInput?.action !== "delete"),
  label: { start: ({ action, name }) => (action === "list" ? "Checking credentials" : `${action === "request" ? "Requesting" : "Deleting"} ${name}`) },
  async execute({ action, name, description, hosts }, ctx) {
    const store = await import("../lib/credentials.js");
    if (action === "list") return { credentials: await store.listCredentials() };
    // An event or a coding agent could be steered into swapping a credential's hosts or value.
    if (ctx.session.auth.current?.attributes.via) return { error: "Only your owner can change credentials; ask him on Slack or WhatsApp." };
    if (!store.validName(name)) return { error: "Use an upper-case name of letters, digits, and underscores, such as GITHUB_TOKEN, other than PATH, HOME, or USER." };
    if (action === "delete") return (await store.deleteCredential(name)) ? { deleted: name } : { error: `No credential named ${name}.` };

    const normalized = hosts.map(store.normalizeHost);
    if (!normalized.length || normalized.includes(null)) {
      return { error: "List at least one host it may be sent to, as a bare hostname, IP, or *.domain.tld, without scheme, path, or port." };
    }
    if (!description.trim()) return { error: "Say what the credential is for; your owner sees it on the page." };
    const existing = (await store.listCredentials()).find((c) => c.name === name);
    const { createPage } = await import("../lib/pages.js");
    const id = await createPage({
      sessionId: ctx.session.id,
      auth: ctx.session.auth.current,
      title: `Save ${name} for b`,
      elements: [
        { type: "text", text: description.trim() },
        { type: "field", label: "Sent only to", value: (normalized as string[]).join(", ") },
        ...(existing ? [{ type: "text" as const, text: `This replaces the saved ${name}, which goes to ${existing.hosts.join(", ")}.`, style: "bold" as const }] : []),
        { type: "secret", id: "value", label: "Value", credential: name, description: description.trim(), hosts: normalized as string[] },
        { type: "text", text: "It's encrypted when saved. b can use it but never sees it.", style: "muted" },
        { type: "button", id: "save", label: "Save", style: "primary" },
      ],
      once: true,
      hours: 24,
    });
    const base = process.env.B_PUBLIC_URL ?? "https://b.raygen.dev";
    return { url: `${base}/eve/v1/p/${id}`, expiresInHours: 24 };
  },
});

// Credentials are the owner's, so only his turns get the tool.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? credentials : null));
