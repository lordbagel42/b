import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { github } from "../lib/github-rest";

// GitHub's MCP server can create and list branches but not delete them, so cleaning up after merged
// PRs stalled on the last step. The repo's default branch is never deleted; GitHub itself refuses
// protected ones.
const github_delete_branches = defineTool({
  description:
    "Delete branches from a GitHub repo as b-the-agent, such as ones whose PRs have merged. Takes up to 100 at once and reports each. " +
    "The repo's default branch is always skipped. alreadyGone means the branch didn't exist when you asked (deleted earlier by someone or something else), " +
    "so count it as done, not as a failure. Check a branch is really done (merged or abandoned) before deleting it.",
  inputSchema: z.object({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name, like lordbagel42/b"),
    branches: z.array(z.string().min(1)).min(1).max(100),
  }),
  availableInSubagents: false,
  label: { start: ({ repo, branches }) => `Deleting ${branches.length} branch${branches.length === 1 ? "" : "es"} on ${repo}` },
  async execute({ repo, branches }) {
    const info = await github(`/repos/${repo}`);
    if (!info.ok) return { error: `GitHub answered ${info.status} for ${repo}: ${(await info.text()).slice(0, 300)}` };
    const defaultBranch = ((await info.json()) as { default_branch: string }).default_branch;
    const results = [];
    for (const branch of [...new Set(branches.map((b) => b.trim().replace(/^refs\/heads\//, "")))]) {
      if (branch === defaultBranch) {
        results.push({ branch, deleted: false, reason: "default branch" });
        continue;
      }
      const ref = branch.split("/").map(encodeURIComponent).join("/");
      const res = await github(`/repos/${repo}/git/refs/heads/${ref}`, "DELETE");
      results.push(
        res.status === 204
          ? { branch, deleted: true }
          : res.status === 422 || res.status === 404
            ? { branch, deleted: false, alreadyGone: true }
            : { branch, deleted: false, reason: `${res.status}: ${(await res.text()).slice(0, 200)}` },
      );
    }
    // "Already gone" isn't a failure: something else (a person, a worker, GitHub's auto-delete) removed it first.
    return {
      repo,
      deleted: results.filter((r) => r.deleted).length,
      alreadyGone: results.filter((r) => "alreadyGone" in r).length,
      failed: results.filter((r) => "reason" in r && r.reason !== "default branch").length,
      results,
    };
  },
});

// Owner-only, including their routines: it changes their repos.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role === "owner" ? github_delete_branches : null));
