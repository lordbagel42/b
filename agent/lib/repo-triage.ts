// Triage for b's own repo: one snapshot of the open pull requests, the open issues and every branch,
// plus the one write the GitHub tools can't do — deleting a branch. The GitHub MCP server has list
// and create for branches and no delete-ref tool at all (checked 2026-12-11, 479 tools left in the
// search), and a branch is deleted with `DELETE /repos/{owner}/{repo}/git/refs`, so app code holding
// b-the-agent's token is the only place a merged branch can actually be cleaned up.
//
// The snapshot reports what GitHub knows (mergeable, mergeable_state, checks) and never decides what
// "needs attention" means: that judgement stays with the model reading it.

const API = "https://api.github.com";

// b-the-agent's GitHub token, the same Vercel Connect connector the GitHub connection uses.
async function token() {
  const { getToken } = await import("@vercel/connect");
  return getToken("github/cyclamen-island", { subject: { type: "app" } });
}

async function github(path: string, init: RequestInit & { signal?: AbortSignal } = {}) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${await token()}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "b",
      ...init.headers,
    },
  });
}

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) throw new Error(`${what} failed: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  return (await response.json()) as T;
}

// A list endpoint, followed for at most `maxPages` pages (GitHub's 100-per-page limit), so one huge
// repo can't turn this into an unbounded crawl.
async function pages<T>(path: string, maxPages: number, signal?: AbortSignal): Promise<T[]> {
  const sep = path.includes("?") ? "&" : "?";
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await json<T[]>(await github(`${path}${sep}per_page=100&page=${page}`, { signal }), `Listing ${path}`);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const days = (iso: string | null | undefined) => (iso ? Math.floor((Date.now() - Date.parse(iso)) / 86_400_000) : null);

type RawPull = {
  number: number;
  title: string;
  state: "open" | "closed";
  draft?: boolean;
  merged_at?: string | null;
  created_at: string;
  updated_at: string;
  comments?: number;
  user?: { login?: string } | null;
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
  base?: { ref?: string } | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
};

type RawBranch = { name: string; protected?: boolean; commit: { sha: string } };
type RawIssue = {
  number: number;
  title: string;
  created_at: string;
  updated_at: string;
  comments?: number;
  labels?: ({ name?: string } | string)[];
  user?: { login?: string } | null;
  pull_request?: unknown;
};

type RawCheckRuns = { total_count: number; check_runs: { status: string; conclusion: string | null }[] };
type RawCombinedStatus = { state: string; statuses: unknown[] };

// "pass" | "fail" | "pending" | "none" from GitHub's check runs, falling back to the legacy commit
// statuses: checks would say "none" on a repo that only ever had a CI service post statuses.
export function checkState(
  runs: { status: string; conclusion: string | null }[],
  combined?: string,
): "pass" | "fail" | "pending" | "none" {
  const live = runs.filter((run) => run.status !== "completed");
  if (live.length) return "pending";
  const done = runs.map((run) => run.conclusion);
  if (done.some((c) => c === "failure" || c === "timed_out" || c === "cancelled" || c === "action_required")) return "fail";
  if (done.some((c) => c === "success" || c === "neutral" || c === "skipped")) return runs.length ? "pass" : "none";
  if (combined === "failure" || combined === "error") return "fail";
  if (combined === "pending") return "pending";
  if (combined === "success") return "pass";
  return "none";
}

export type BranchKind = "default" | "deletable" | "open" | "closed-unmerged" | "no-pull-request" | "protected";

// What happened to each branch's PR, decided from the PR list alone. `deletable` is the only kind
// the delete action will touch: its PR merged, nothing has it open, and it isn't main or protected.
export function classifyBranches(input: {
  branches: { name: string; protected?: boolean }[];
  pullRequests: { number: number; state: string; merged_at?: string | null; head: { ref: string; repo?: { full_name?: string } | null } }[];
  defaultBranch: string;
  fullName: string;
}): { name: string; kind: BranchKind; pullRequest?: number }[] {
  // A branch name is only this repo's when the PR came from this repo: a fork's `main` is not ours.
  const here = input.pullRequests.filter((pr) => (pr.head.repo?.full_name ?? input.fullName) === input.fullName);
  return input.branches.map((branch) => {
    if (branch.name === input.defaultBranch) return { name: branch.name, kind: "default" as const };
    const mine = here.filter((pr) => pr.head.ref === branch.name);
    const open = mine.find((pr) => pr.state === "open");
    if (open) return { name: branch.name, kind: "open" as const, pullRequest: open.number };
    if (branch.protected) return { name: branch.name, kind: "protected" as const };
    const merged = mine.find((pr) => pr.merged_at);
    if (merged) return { name: branch.name, kind: "deletable" as const, pullRequest: merged.number };
    const closed = mine.find((pr) => pr.state === "closed");
    if (closed) return { name: branch.name, kind: "closed-unmerged" as const, pullRequest: closed.number };
    return { name: branch.name, kind: "no-pull-request" as const };
  });
}

export type RepoState = Awaited<ReturnType<typeof collectRepoState>>;

/** Everything the triage run needs, in about 2 requests per open PR and one per list page. */
export async function collectRepoState(input: { owner: string; repo: string; signal?: AbortSignal }) {
  const { owner, repo, signal } = input;
  const full = `${owner}/${repo}`;
  const info = await json<{ default_branch: string }>(await github(`/repos/${full}`, { signal }), `Reading ${full}`);
  const [openPulls, allPulls, branches, rawIssues] = await Promise.all([
    pages<RawPull>(`/repos/${full}/pulls?state=open`, 2, signal),
    pages<RawPull>(`/repos/${full}/pulls?state=all&sort=updated&direction=desc`, 5, signal),
    pages<RawBranch>(`/repos/${full}/branches`, 3, signal),
    pages<RawIssue>(`/repos/${full}/issues?state=open`, 2, signal),
  ]);

  const pullRequests = await Promise.all(
    openPulls.map(async (summary) => {
      // The list endpoint doesn't compute `mergeable`; the single-PR endpoint does, and answers null
      // the first time it has to work it out. One short retry is cheaper than reporting "unknown".
      let pr = await json<RawPull>(await github(`/repos/${full}/pulls/${summary.number}`, { signal }), `Reading PR ${summary.number}`);
      if (pr.mergeable === null || pr.mergeable === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        pr = await json<RawPull>(await github(`/repos/${full}/pulls/${summary.number}`, { signal }), `Reading PR ${summary.number}`);
      }
      const [runs, combined] = await Promise.all([
        github(`/repos/${full}/commits/${pr.head.sha}/check-runs`, { signal }).then((res) =>
          res.ok ? (res.json() as Promise<RawCheckRuns>) : Promise.resolve({ total_count: 0, check_runs: [] }),
        ),
        github(`/repos/${full}/commits/${pr.head.sha}/status`, { signal }).then((res) =>
          res.ok ? (res.json() as Promise<RawCombinedStatus>) : Promise.resolve({ state: "unknown", statuses: [] }),
        ),
      ]);
      return {
        number: pr.number,
        title: clip(pr.title, 90),
        author: pr.user?.login ?? "unknown",
        branch: pr.head.ref,
        draft: pr.draft === true,
        // GitHub's own words: clean, blocked, dirty, behind, unstable, or unknown.
        mergeable: pr.mergeable === true ? "yes" : pr.mergeable === false ? "no" : "unknown",
        mergeableState: pr.mergeable_state ?? "unknown",
        checks: checkState(runs.check_runs, combined.state),
        comments: pr.comments ?? 0,
        daysOpen: days(pr.created_at),
        daysSinceUpdate: days(pr.updated_at),
      };
    }),
  );

  const classified = classifyBranches({
    branches,
    pullRequests: allPulls,
    defaultBranch: info.default_branch,
    fullName: full,
  });
  const ofKind = (kind: BranchKind) => classified.filter((branch) => branch.kind === kind);

  const issues = rawIssues
    .filter((issue) => !issue.pull_request)
    .map((issue) => ({
      number: issue.number,
      title: clip(issue.title, 90),
      labels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : (label.name ?? ""))).filter(Boolean),
      author: issue.user?.login ?? "unknown",
      comments: issue.comments ?? 0,
      daysOpen: days(issue.created_at),
      daysSinceUpdate: days(issue.updated_at),
    }))
    // Least recently touched first: a quiet issue is the one worth naming.
    .sort((a, b) => (a.daysSinceUpdate ?? 0) - (b.daysSinceUpdate ?? 0) || a.number - b.number);

  return {
    repo: full,
    defaultBranch: info.default_branch,
    counts: {
      openPullRequests: pullRequests.length,
      openIssues: issues.length,
      branches: branches.length,
      deletableBranches: ofKind("deletable").length,
    },
    pullRequests,
    issues,
    branches: {
      // Names only, and capped: a long history of merged branches is the normal case, and there is
      // no judgement to make on any of them once they're on this list.
      deletable: ofKind("deletable").map((branch) => branch.name).slice(0, 80),
      deletableTotal: ofKind("deletable").length,
      open: ofKind("open").map((branch) => ({ name: branch.name, pullRequest: branch.pullRequest })),
      closedUnmerged: ofKind("closed-unmerged").map((branch) => ({ name: branch.name, pullRequest: branch.pullRequest })),
      noPullRequest: ofKind("no-pull-request").map((branch) => branch.name).slice(0, 40),
      noPullRequestTotal: ofKind("no-pull-request").length,
      protected: ofKind("protected").map((branch) => branch.name),
    },
  };
}

export type DeleteResult = { branch: string; deleted: boolean; head?: string; why?: string };

/**
 * Deletes one branch, re-checking for itself before it does: not the default branch, not protected,
 * no open PR, and a merged PR on it (or `force` for a branch that never had one). The checks live
 * here rather than in the caller so a model can't talk the tool into deleting a live branch.
 */
export async function deleteBranch(input: {
  owner: string;
  repo: string;
  branch: string;
  force?: boolean;
  signal?: AbortSignal;
}): Promise<DeleteResult> {
  const { owner, repo, branch, force = false, signal } = input;
  const full = `${owner}/${repo}`;
  const encoded = branch
    .replace(/^refs\/heads\//, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const info = await json<{ default_branch: string }>(await github(`/repos/${full}`, { signal }), `Reading ${full}`);
  if (encoded === info.default_branch) return { branch, deleted: false, why: "that's the default branch" };

  const found = await github(`/repos/${full}/branches/${encoded}`, { signal });
  if (found.status === 404) return { branch, deleted: false, why: "no such branch (already deleted?)" };
  const tip = await json<RawBranch>(found, `Reading branch ${branch}`);
  if (tip.protected) return { branch, deleted: false, why: "the branch is protected" };

  const pulls = await pages<RawPull>(`/repos/${full}/pulls?state=all&head=${encodeURIComponent(`${owner}:${encoded}`)}`, 2, signal);
  const open = pulls.find((pr) => pr.state === "open");
  if (open) return { branch, deleted: false, why: `it has an open PR (#${open.number})` };
  const merged = pulls.find((pr) => pr.merged_at);
  if (!merged && !force) {
    return {
      branch,
      deleted: false,
      why: "no merged PR on this branch, so it isn't a leftover; pass force for a branch that never had one",
    };
  }

  const gone = await github(`/repos/${full}/git/refs/heads/${encoded}`, { method: "DELETE", signal });
  if (gone.status === 204 || gone.status === 200) return { branch, deleted: true, head: tip.commit.sha };
  return { branch, deleted: false, why: `GitHub answered ${gone.status}: ${clip(await gone.text(), 160)}` };
}

// How often the triage wakes: the schedule ticks hourly and this decides which ticks run, so the
// cadence is an env var and not a code change. 0 turns it off without deleting the schedule.
export function triageHours() {
  const raw = process.env.B_REPO_TRIAGE_HOURS?.trim();
  if (!raw) return 4;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours >= 0 ? Math.floor(hours) : 4;
}

export function triageDue(now: Date) {
  const hours = triageHours();
  if (hours <= 0) return false;
  const hour = now.getUTCHours();
  if (hours >= 24) return hour === 0;
  return hour % hours === 0;
}
