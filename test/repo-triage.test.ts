// Tests the repo triage: which branches count as leftovers, which merges count as mergeable, and the
// guard on the one destructive thing it does (deleting a branch). GitHub and the Vercel Connect token
// endpoint are stubbed, the same way test/slack-read.test.ts does it.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// Vercel Connect needs an OIDC token to mint a connector token; any unexpired JWT shape will do here.
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
process.env.VERCEL_OIDC_TOKEN = `${b64({ alg: "none" })}.${b64({ exp: 9999999999, project_id: "p", owner_id: "t" })}.x`;

const { checkState, classifyBranches, deleteBranch, collectRepoState, triageDue, triageHours } = await import(
  "../agent/lib/repo-triage.ts"
);
const { default: tool } = await import("../agent/tools/repo_triage.ts");

const OWNER = "lordbagel42";
const REPO = "b";
const FULL = `${OWNER}/${REPO}`;

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let routes: Record<string, Handler> = {};
const calls: { method: string; path: string }[] = [];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.vercel.com") return Response.json({ token: "gh-test", expiresAt: Date.now() + 3_600_000 });
  const raw = url.pathname.slice("/repos/".length);
  const [owner, repo, ...rest] = raw.split("/");
  assert.equal(`${owner}/${repo}`, FULL, `unexpected repo in ${url.pathname}`);
  const method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, path: `/${rest.join("/")}` });
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer gh-test");
  const handler = routes[`${method} /${rest.join("/")}`];
  if (!handler) return new Response(`no stub for ${method} /${rest.join("/")}`, { status: 404 });
  return handler(url, init);
}) as typeof fetch;

const pull = (over: Record<string, unknown> = {}) => ({
  number: 1,
  title: "a change",
  state: "open",
  created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  updated_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  comments: 0,
  user: { login: "b-the-agent" },
  head: { ref: "feat/thing", sha: "abc123", repo: { full_name: FULL } },
  base: { ref: "main" },
  mergeable: true,
  mergeable_state: "clean",
  ...over,
});

beforeEach(() => {
  routes = {};
  calls.length = 0;
});

test("branch classification: only a merged, unopen, unprotected branch is deletable", () => {
  const classified = classifyBranches({
    fullName: FULL,
    defaultBranch: "main",
    branches: [
      { name: "main" },
      { name: "feat/merged" },
      { name: "feat/open" },
      { name: "feat/closed" },
      { name: "orphan" },
      { name: "kept", protected: true },
    ],
    pullRequests: [
      { number: 10, state: "closed", merged_at: "2026-12-10T00:00:00Z", head: { ref: "feat/merged", repo: { full_name: FULL } } },
      { number: 11, state: "open", merged_at: null, head: { ref: "feat/open", repo: { full_name: FULL } } },
      { number: 12, state: "closed", merged_at: null, head: { ref: "feat/closed", repo: { full_name: FULL } } },
      { number: 13, state: "closed", merged_at: "2026-12-10T00:00:00Z", head: { ref: "kept", repo: { full_name: FULL } } },
    ],
  });
  const kinds = Object.fromEntries(classified.map((branch) => [branch.name, branch.kind]));
  assert.deepEqual(kinds, {
    main: "default",
    "feat/merged": "deletable",
    "feat/open": "open",
    "feat/closed": "closed-unmerged",
    orphan: "no-pull-request",
    kept: "protected",
  });
});

test("a fork's branch with the same name is not this repo's PR", () => {
  const [branch] = classifyBranches({
    fullName: FULL,
    defaultBranch: "main",
    branches: [{ name: "feat/thing" }],
    // A PR whose head lives on someone's fork: its branch never existed here.
    pullRequests: [{ number: 9, state: "closed", merged_at: "2026-12-10T00:00:00Z", head: { ref: "feat/thing", repo: { full_name: "someone/fork" } } }],
  });
  assert.equal(branch.kind, "no-pull-request");
});

test("a branch with an open PR on it is never deletable, even after an earlier one merged", () => {
  const [branch] = classifyBranches({
    fullName: FULL,
    defaultBranch: "main",
    branches: [{ name: "reused" }],
    pullRequests: [
      { number: 1, state: "closed", merged_at: "2026-12-01T00:00:00Z", head: { ref: "reused", repo: { full_name: FULL } } },
      { number: 2, state: "open", merged_at: null, head: { ref: "reused", repo: { full_name: FULL } } },
    ],
  });
  assert.equal(branch.kind, "open");
});

test("checks: running beats failed, failed beats passed, and statuses cover a repo with no check runs", () => {
  assert.equal(checkState([]), "none");
  assert.equal(checkState([{ status: "completed", conclusion: "success" }]), "pass");
  assert.equal(checkState([{ status: "completed", conclusion: "success" }, { status: "in_progress", conclusion: null }]), "pending");
  assert.equal(
    checkState([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }]),
    "fail",
  );
  // No check runs at all but a legacy commit status: that's the CI signal.
  assert.equal(checkState([], "failure"), "fail");
  assert.equal(checkState([], "pending"), "pending");
  assert.equal(checkState([], "success"), "pass");
});

test("cadence: hourly ticks, four by default, and 0 turns it off", () => {
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 11, hour, 0, 0));
  delete process.env.B_REPO_TRIAGE_HOURS;
  assert.equal(triageHours(), 4);
  assert.deepEqual([0, 1, 4, 5, 8].map((hour) => triageDue(at(hour))), [true, false, true, false, true]);
  process.env.B_REPO_TRIAGE_HOURS = "6";
  assert.equal(triageHours(), 6);
  assert.deepEqual([0, 3, 6, 12].map((hour) => triageDue(at(hour))), [true, false, true, true]);
  process.env.B_REPO_TRIAGE_HOURS = "0";
  assert.equal(triageDue(at(0)), false);
  process.env.B_REPO_TRIAGE_HOURS = "nonsense";
  assert.equal(triageHours(), 4);
  delete process.env.B_REPO_TRIAGE_HOURS;
});

test("the state snapshot reads the merge verdict, the checks, the issues and the branch kinds", async () => {
  routes["GET /"] = () => Response.json({ default_branch: "main" });
  routes["GET /pulls"] = (url) =>
    url.searchParams.get("state") === "open"
      ? Response.json([pull()])
      : Response.json([
          pull(),
          pull({ number: 2, state: "closed", merged_at: "2026-12-09T00:00:00Z", head: { ref: "feat/gone", sha: "def456", repo: { full_name: FULL } } }),
        ]);
  routes["GET /pulls/1"] = () => Response.json(pull());
  routes["GET /commits/abc123/check-runs"] = () => Response.json({ total_count: 1, check_runs: [{ status: "completed", conclusion: "failure" }] });
  routes["GET /commits/abc123/status"] = () => Response.json({ state: "unknown", statuses: [] });
  routes["GET /branches"] = () => Response.json([
    { name: "main", commit: { sha: "aaa" } },
    { name: "feat/thing", commit: { sha: "abc123" } },
    { name: "feat/gone", commit: { sha: "def456" } },
  ]);
  routes["GET /issues"] = () =>
    Response.json([
      { number: 26, title: "whatsapp latency", created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", labels: [{ name: "performance" }] },
      // The issues endpoint also returns PRs; they must not be counted twice.
      { number: 1, title: "a change", created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", pull_request: {} },
    ]);

  const state = await collectRepoState({ owner: OWNER, repo: REPO });
  assert.equal(state.defaultBranch, "main");
  assert.deepEqual(state.counts, { openPullRequests: 1, openIssues: 1, branches: 3, deletableBranches: 1 });
  assert.equal(state.pullRequests[0].mergeable, "yes");
  assert.equal(state.pullRequests[0].mergeableState, "clean");
  assert.equal(state.pullRequests[0].checks, "fail");
  assert.equal(state.pullRequests[0].daysOpen, 3);
  assert.deepEqual(state.branches.deletable, ["feat/gone"]);
  assert.equal(state.issues[0].number, 26);
  assert.deepEqual(state.issues[0].labels, ["performance"]);
});

test("delete: refuses main, a missing branch, a protected branch and a branch with an open PR", async () => {
  routes["GET /"] = () => Response.json({ default_branch: "main" });
  routes["GET /branches/main"] = () => Response.json({ name: "main", commit: { sha: "aaa" }, protected: false });
  routes["GET /branches/protected"] = () => Response.json({ name: "protected", commit: { sha: "bbb" }, protected: true });
  routes["GET /branches/live"] = () => Response.json({ name: "live", commit: { sha: "ccc" }, protected: false });
  routes["GET /pulls"] = (url) =>
    decodeURIComponent(url.searchParams.get("head") ?? "") === "lordbagel42:live"
      ? Response.json([{ number: 7, state: "open", merged_at: null, head: { ref: "live" } }])
      : Response.json([]);

  const main = await deleteBranch({ owner: OWNER, repo: REPO, branch: "main" });
  assert.equal(main.deleted, false);
  assert.match(main.why ?? "", /default branch/);

  const missing = await deleteBranch({ owner: OWNER, repo: REPO, branch: "not-there" });
  assert.equal(missing.deleted, false);
  assert.match(missing.why ?? "", /no such branch/);

  const guarded = await deleteBranch({ owner: OWNER, repo: REPO, branch: "protected" });
  assert.equal(guarded.deleted, false);
  assert.match(guarded.why ?? "", /protected/);

  const live = await deleteBranch({ owner: OWNER, repo: REPO, branch: "live" });
  assert.equal(live.deleted, false);
  assert.match(live.why ?? "", /open PR \(#7\)/);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 0, "nothing was deleted");
});

test("delete: a merged branch goes, keeps its tip sha for restoring, and a no-PR branch needs force", async () => {
  routes["GET /"] = () => Response.json({ default_branch: "main" });
  routes["GET /branches/feat/merged"] = () => Response.json({ name: "feat/merged", commit: { sha: "abc123" }, protected: false });
  routes["GET /branches/orphan"] = () => Response.json({ name: "orphan", commit: { sha: "def456" }, protected: false });
  routes["GET /pulls"] = (url) => {
    const head = decodeURIComponent(url.searchParams.get("head") ?? "");
    if (head === "lordbagel42:feat/merged") {
      return Response.json([{ number: 10, state: "closed", merged_at: "2026-12-10T00:00:00Z", head: { ref: "feat/merged" } }]);
    }
    return Response.json([]);
  };
  routes["DELETE /git/refs/heads/feat/merged"] = () => new Response(null, { status: 204 });
  routes["DELETE /git/refs/heads/orphan"] = () => new Response(null, { status: 204 });

  const merged = await deleteBranch({ owner: OWNER, repo: REPO, branch: "feat/merged" });
  assert.deepEqual(merged, { branch: "feat/merged", deleted: true, head: "abc123" });
  // The slash in a branch name stays in the ref path, so `heads/feat/merged` is one ref.
  assert.ok(calls.some((call) => call.method === "DELETE" && call.path === "/git/refs/heads/feat/merged"));

  const orphan = await deleteBranch({ owner: OWNER, repo: REPO, branch: "orphan" });
  assert.equal(orphan.deleted, false);
  assert.match(orphan.why ?? "", /no merged PR/);
  assert.equal(calls.filter((call) => call.path === "/git/refs/heads/orphan").length, 0);

  const forced = await deleteBranch({ owner: OWNER, repo: REPO, branch: "orphan", force: true });
  assert.equal(forced.deleted, true);
});

test("the tool is a schedule/owner tool and drives the library", async () => {
  routes["GET /"] = () => Response.json({ default_branch: "main" });
  routes["GET /pulls"] = () => Response.json([]);
  routes["GET /branches"] = () => Response.json([{ name: "main", commit: { sha: "aaa" } }]);
  routes["GET /issues"] = () => Response.json([]);

  const schedule = { authenticator: "app", principalId: "eve:app", principalType: "runtime" };
  const guest = { authenticator: "slack", principalId: "U_GUEST", attributes: { role: "guest" } };
  const inner = (dynamic: any) => dynamic[Object.getOwnPropertySymbols(dynamic)[0]!];
  const ctx = (auth: object) => ({ session: { auth: { current: auth } }, abortSignal: new AbortController().signal });

  assert.equal(inner(tool)(ctx(guest)), null, "guests don't get the tool");
  const chosen = inner(tool)(ctx(schedule));
  assert.ok(chosen, "a scheduled run gets the tool");

  const state = await chosen.execute({ action: "state", branches: [], force: false }, ctx(schedule));
  assert.equal(state.counts.openPullRequests, 0);
  const empty = await chosen.execute({ action: "delete_branches", branches: [], force: false }, ctx(schedule));
  assert.match(empty.error, /Which branches/);
});
