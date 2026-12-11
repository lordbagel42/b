import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

// GitHub's MCP server has no tool for repository invitations, so b-the-agent couldn't join repos
// its owner invited it to. These are the two REST calls, with the same token as the GitHub connection.
async function github(path: string, method = "GET") {
  const { getToken } = await import("@vercel/connect");
  const t = await getToken("github/cyclamen-island", { subject: { type: "app" } });
  const token = typeof t === "string" ? t : (t as { token: string }).token;
  return fetch(`https://api.github.com${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "b", "x-github-api-version": "2022-11-28" },
  });
}

const github_invitations = defineTool({
  description:
    "List your GitHub account's (b-the-agent's) pending repository invitations, or accept one so you can reach a private repo someone invited you to. " +
    "Accept only when your owner asked you to or the invite is from them (lordbagel42); otherwise ask them first.",
  // Both required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["list", "accept"]),
    invitationId: z.number().int().describe("The invitation to accept, from list. Pass 0 when listing."),
  }),
  availableInSubagents: false,
  async execute({ action, invitationId }) {
    const res = await github("/user/repository_invitations");
    if (!res.ok) return { error: `GitHub answered ${res.status}: ${(await res.text()).slice(0, 300)}` };
    const invites = ((await res.json()) as any[]).map((i) => ({
      invitationId: i.id as number,
      repo: i.repository.full_name as string,
      private: i.repository.private as boolean,
      from: i.inviter?.login as string,
      permission: i.permissions as string,
      invitedAt: i.created_at as string,
    }));
    if (action === "list") return { invitations: invites };
    const invite = invites.find((i) => i.invitationId === invitationId);
    if (!invite) return { error: `No pending invitation ${invitationId}.`, invitations: invites };
    const accepted = await github(`/user/repository_invitations/${invitationId}`, "PATCH");
    if (accepted.status !== 204) return { error: `GitHub answered ${accepted.status}: ${(await accepted.text()).slice(0, 300)}` };
    return { accepted: invite.repo, permission: invite.permission, from: invite.from };
  },
});

// Owner-only: accepting an invite gives b's account access to someone's repo.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? github_invitations : null));
