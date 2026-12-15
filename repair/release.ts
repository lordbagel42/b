import { github } from "../agent/lib/github-rest.js";

const repo = "/repos/lordbagel42/b";
const domain = "b.raygen.dev";

function revision(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw Error("invalid revision");
  return value;
}

async function git(path: string, method = "GET", body?: object) {
  const result = await github(`${repo}/git/${path}`, method, body, "error");
  if (!result.ok) throw Error(`GitHub ${method} ${path}: ${result.status}`);
  return result.json();
}

export async function head(): Promise<string> {
  return revision((await git("ref/heads/main")).object.sha);
}

type Entry = { path: string; type: string; mode: string; sha: string };
function regular(entry: Entry) {
  return entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

async function treeAt(sha: string) {
  const tree: { truncated: boolean; tree: Entry[]; sha: string } = await git(`trees/${revision(sha)}?recursive=1`);
  if (tree.truncated !== false) throw Error("incomplete Git tree");
  return tree;
}

export async function paths(sha: string): Promise<string[]> {
  return (await treeAt(sha)).tree.filter(regular).map((file) => file.path);
}

export async function read(sha: string, path: string): Promise<string> {
  const entry = (await treeAt(sha)).tree.find((file) => file.path === path);
  if (!entry || !regular(entry)) throw Error("not a regular file");
  const blob = await git(`blobs/${revision(entry.sha)}`);
  if (blob.encoding !== "base64") throw Error("unexpected blob encoding");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(blob.content, "base64"));
}

export async function archive(sha: string): Promise<Buffer> {
  const response = await github(`${repo}/tarball/${revision(sha)}`, "GET", undefined, "manual");
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw Error(`GitHub archive: ${response.status}`);
  // Follow only the pinned codeload URL, without forwarding the app credential.
  const url = new URL(location);
  if (
    url.origin !== "https://codeload.github.com" ||
    ![`/lordbagel42/b/legacy.tar.gz/${sha}`, `/lordbagel42/b/tar.gz/${sha}`].includes(url.pathname)
  )
    throw Error("unexpected archive redirect");
  const download = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!download.ok) throw Error(`GitHub download: ${download.status}`);
  const bytes = Buffer.from(await download.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw Error("invalid gzip archive");
  return bytes;
}

export async function prepare(base: string, files: Record<string, string | null>, id: string, kind = "bug"): Promise<string> {
  const source = await treeAt(base);
  const entries = new Map(source.tree.map((entry) => [entry.path, entry]));
  const tree = Object.entries(files).map(([path, content]) => {
    const parts = path.split("/");
    if (
      (typeof content !== "string" && content !== null) ||
      /[\\\0]/.test(path) ||
      parts.some((part) => !part || part === "." || part === ".." || /^\.git$/i.test(part))
    )
      throw Error("invalid file");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (Object.hasOwn(files, parent) || (entries.has(parent) && entries.get(parent)?.type !== "tree")) throw Error("invalid parent");
    }
    const entry = entries.get(path);
    if (entry && !regular(entry)) throw Error("not a regular file");
    // A null sha deletes the file from the base tree.
    if (content === null) {
      if (!entry) throw Error("not a regular file");
      return { path, type: "blob", mode: entry.mode, sha: null };
    }
    return { path, type: "blob", mode: entry?.mode ?? "100644", content };
  });
  if (!tree.length) throw Error("empty repair");
  // GET trees/{commit} echoes the requested commit ID, not the root tree ID.
  const root = revision((await git(`commits/${base}`)).tree.sha);
  const next = await git("trees", "POST", { base_tree: root, tree });
  if (next.sha === root) throw Error("unchanged tree");
  const commit = await git("commits", "POST", {
    message: `${kind === "feature" ? "feat" : "fix"}(reports): ${id}`,
    parents: [base],
    tree: revision(next.sha),
  });
  return revision(commit.sha);
}

export async function restore(base: string, target: string) {
  const candidate = await git(`commits/${revision(target)}`);
  if (candidate.parents.length !== 1 || candidate.parents[0].sha !== revision(base)) throw Error("unexpected predecessor");
  const original = await git(`commits/${base}`);
  const commit = await git("commits", "POST", {
    message: `revert(factory): restore tree before ${target}`,
    parents: [target],
    tree: revision(original.tree.sha),
  });
  return revision(commit.sha);
}

export async function health() {
  const response = await fetch(`https://${domain}/eve/v1/routines/health?probe=${Date.now()}`, {
    signal: AbortSignal.timeout(10000),
    redirect: "error",
    cache: "no-store",
  });
  return response.status === 200 && (await response.text()) === "ok" ? true : response.status >= 500 ? false : null;
}

export async function publish(base: string, sha: string): Promise<void> {
  revision(base);
  const commit = await git(`commits/${revision(sha)}`);
  if (commit.sha !== sha || commit.parents.length !== 1 || commit.parents[0].sha !== base) throw Error("unsafe ref update");
  if ((await head()) !== base) throw Error("main moved");
  const updated = await git("refs/heads/main", "PATCH", { sha, force: false });
  if (updated.object.sha !== sha) throw Error("unexpected ref update");
}

async function vercel(path: string) {
  const token = process.env.B_REPAIR_VERCEL_READ_TOKEN || process.env.VERCEL_ATLAS_TOKEN || process.env.VERCEL_TOKEN;
  if (!token) throw Error("missing Vercel token");
  const url = new URL(path, "https://api.vercel.com");
  url.searchParams.set("slug", "raygen");
  const result = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!result.ok) throw Error(`Vercel ${url.pathname}: ${result.status}`);
  return result.json();
}

export async function deployment(sha: string): Promise<"live" | "failed" | "pending"> {
  revision(sha);
  // Production cron runs on the promoted deployment. No account-wide token is needed.
  if (!process.env.B_REPAIR_VERCEL_READ_TOKEN && !process.env.VERCEL_ATLAS_TOKEN && !process.env.VERCEL_TOKEN) {
    const response = await github(`${repo}/commits/${sha}/status`);
    if (!response.ok) throw Error("cannot read deployment checks");
    const { statuses } = await response.json();
    // Vercel reports one status for the entire buildCommand, including typecheck and tests.
    const state = statuses.find((s: { context: string }) => s.context === "Vercel")?.state;
    if (state === "failure" || state === "error") return "failed";
    return state === "success" && process.env.VERCEL_ENV === "production" && process.env.VERCEL_GIT_COMMIT_SHA === sha ? "live" : "pending";
  }
  // Query the serving hostname itself: a READY build can be staged or superseded.
  const serving = await vercel(`/v13/deployments/${domain}`);
  if (serving.name !== "b" || !serving.projectId) throw Error("unexpected Vercel project");
  if (
    serving.target === "production" &&
    serving.readyState === "READY" &&
    serving.meta?.githubCommitSha === sha &&
    Array.isArray(serving.alias) &&
    serving.alias.includes(domain)
  )
    return "live";

  const query = new URLSearchParams({ projectId: serving.projectId, target: "production", "meta-githubCommitSha": sha, limit: "1" });
  const [latest] = (await vercel(`/v6/deployments?${query}`)).deployments;
  if (
    latest?.target === "production" &&
    latest.meta?.githubCommitSha === sha &&
    ["ERROR", "CANCELED"].includes(latest.readyState ?? latest.state)
  )
    return "failed";
  return "pending";
}
