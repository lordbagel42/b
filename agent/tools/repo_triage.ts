import { isScheduleAuth } from "eve/schedules";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { isOwner } from "../lib/owner.js";
import { collectRepoState, deleteBranch, type DeleteResult } from "../lib/repo-triage.js";

// b's own repo, serviced from the inside: the snapshot a triage run reads, and the branch deletion
// the GitHub tools can't do (they list and create branches, never delete one).
const OWNER = "lordbagel42";
const REPO = "b";

const repo_triage = defineTool({
  description:
    `Triage ${OWNER}/${REPO} in one call. action "state" returns every open pull request with GitHub's own merge ` +
    'verdict (mergeable yes/no, mergeableState clean/blocked/dirty/behind/unstable, checks pass/fail/pending) and ' +
    "age, every open issue, and every branch sorted into deletable (its PR merged and nothing is open on it), " +
    "open, closed-unmerged and no-pull-request. " +
    'action "delete_branches" deletes the branches you name. It re-checks each one itself and refuses the default ' +
    "branch, a protected branch, one with an open PR, and one with no merged PR (force overrides only the last of " +
    "those). This is the only way to delete a branch: the GitHub tools have no delete-ref tool. A deletion is " +
    "reversible with `git push origin <head>:refs/heads/<branch>`, and the head sha comes back in the result.",
  // All required: a weaker model drops optional arguments.
  inputSchema: z.object({
    action: z.enum(["state", "delete_branches"]).describe('"state" to read, "delete_branches" to delete.'),
    branches: z.array(z.string()).describe('Branch names to delete, from state\'s `deletable` list. Pass [] for "state".'),
    force: z.boolean().describe("Delete even a branch with no merged PR. Pass false unless you mean it."),
  }),
  availableInSubagents: false,
  label: { start: ({ action }) => `Repo triage: ${action}` },
  async execute({ action, branches, force }, ctx) {
    if (action === "state") return collectRepoState({ owner: OWNER, repo: REPO, signal: ctx.abortSignal });
    const names = [...new Set(branches.map((name) => name.trim()).filter(Boolean))];
    if (!names.length) return { error: 'Which branches? Pass names from state\'s `deletable` list.' };
    if (names.length > 80) return { error: `That's ${names.length} branches at once; the cap is 80 per call.` };
    // Six at a time: a repo with dozens of dead branches finishes in a few seconds instead of a
    // minute, and the checks still run per branch inside deleteBranch.
    const results: DeleteResult[] = [];
    for (let index = 0; index < names.length; index += 6) {
      const chunk = names.slice(index, index + 6);
      results.push(...(await Promise.all(chunk.map((branch) => deleteBranch({ owner: OWNER, repo: REPO, branch, force, signal: ctx.abortSignal })))));
    }
    return {
      deleted: results.filter((result) => result.deleted).map((result) => result.branch),
      kept: results.filter((result) => !result.deleted),
      note: "restore any of these with `git push origin <head>:refs/heads/<branch>`",
    };
  },
});

// Owner and scheduled runs only: a guest asking b to tidy its repo is not a thing, and the delete
// action reaches a real branch.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  return isOwner(caller) || isScheduleAuth(caller) ? repo_triage : null;
});
