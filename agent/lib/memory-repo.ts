// b's long-term memory: a GitHub repo of Markdown that b edits through the GitHub API.
// Every write is one commit on the default branch, so git history is the audit log and the undo button.

const API = "https://api.github.com";

function config() {
  const repo = process.env.B_MEMORY_REPO;
  if (!repo) throw new Error("Memory isn't configured (B_MEMORY_REPO is missing).");
  return { repo, branch: process.env.B_MEMORY_BRANCH ?? "main" };
}

// b-the-agent's GitHub token, from the Vercel Connect connector attached to this project.
async function token() {
  const { getToken } = await import("@vercel/connect");
  return getToken("github/cyclamen-island", { subject: { type: "app" } });
}

async function github(path: string, init: RequestInit & { signal?: AbortSignal } = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${await token()}`,
      "x-github-api-version": "2022-11-28",
      ...init.headers,
    },
  });
  return response;
}

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) throw new Error(`${what} failed: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

// Rejects paths that could escape the repo or touch git internals.
export function cleanPath(path: string) {
  const parts = path.replace(/^\/+/, "").split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "." || part === ".." || part.startsWith(".git"))) {
    throw new Error(`Invalid memory path: ${path}`);
  }
  return parts.join("/");
}

function encodePath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

export type MemoryFile = { path: string; content: string; sha: string };

// One entry per file in the repo, as the tree listing names it.
export type Listing = { path: string; size: number; sha: string }[];

// The listing every turn starts with, kicked at turn start instead of when recall asks for it.
// memory_recall's `listFiles` phase is 160-450 ms on every turn and it is the first thing recall
// awaits, while a turn spends ~270 ms of its own work before recall begins (pre_model `at`): that
// window is free, so the GitHub round trip happens inside it instead of on top of it.
//
// One listing per turn. Every reader in the turn shares it, so the turn never asks GitHub for the
// same tree twice, and the next turn starting replaces it; a write drops it on the floor and nothing
// is ever served more than PREFETCH_FRESH_MS old.
//
// The slot lives on globalThis, NOT in a module-level variable: the eve bundler emits separate
// tree-shaken copies of this module per chunk (see lib/turn-clock.ts), so a module-level slot would
// be one the prefetching copy writes and the recalling copy never sees. Do not "simplify" it.
const PREFETCH_FRESH_MS = 5_000;
const PREFETCH_TIMEOUT_MS = 5_000;

type Prefetch = { turnId: string; started: number; listing: Promise<Listing> };
type PrefetchSlots = { entry: Prefetch | null };

const slots: PrefetchSlots = ((globalThis as { __b_listing_prefetch__?: PrefetchSlots }).__b_listing_prefetch__ ??= {
  entry: null,
});

/**
 * Start this turn's tree listing now, so recall finds it already in flight. One per turn: a second
 * call for the same turn does nothing, and the next turn replaces it. Never throws and never awaited:
 * if this one dies, recall fetches its own.
 */
export function prefetchFiles(turnId: string): void {
  try {
    const entry = slots.entry;
    if (entry && entry.turnId === turnId && Date.now() - entry.started <= PREFETCH_FRESH_MS) return;
    const fresh: Prefetch = {
      turnId,
      started: Date.now(),
      listing: fetchListing(AbortSignal.timeout(PREFETCH_TIMEOUT_MS)),
    };
    // Nothing may be waiting on it (a dispatched turn, a turn that never recalls), so its rejection
    // has to be handled here, and a dead promise must not be left where the next turn would read it.
    fresh.listing.catch(() => {
      if (slots.entry === fresh) slots.entry = null;
    });
    slots.entry = fresh;
  } catch {
    // Nothing to do: recall will fetch the listing itself.
  }
}

/** The turn's listing while it is fresh, shared by every reader in the turn; else nothing. */
function sharedListing(): Promise<Listing> | null {
  try {
    const entry = slots.entry;
    if (!entry) return null;
    if (Date.now() - entry.started > PREFETCH_FRESH_MS) {
      slots.entry = null;
      return null;
    }
    return entry.listing;
  } catch {
    return null;
  }
}

/** A write makes any listing in flight old news: drop it, so the next reader sees the new tree. */
function forgetPrefetch(): void {
  try {
    slots.entry = null;
  } catch {
    // Nothing to do.
  }
}

// All files in the repo with their sizes, from one API call.
async function fetchListing(signal?: AbortSignal): Promise<Listing> {
  const { repo, branch } = config();
  const tree = await json<{ tree: { path: string; type: string; size?: number; sha: string }[]; truncated: boolean }>(
    await github(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { signal }),
    "Listing memory",
  );
  // Skip dot-paths such as .github/: they aren't memory, and cleanPath refuses them anyway.
  return tree.tree
    .filter((entry) => entry.type === "blob" && !entry.path.split("/").some((part) => part.startsWith(".")))
    .map((entry) => ({ path: entry.path, size: entry.size ?? 0, sha: entry.sha }));
}

// All files in the repo with their sizes: the turn's listing when there is one, else one API call.
export async function listFiles(signal?: AbortSignal): Promise<Listing> {
  const shared = sharedListing();
  if (!shared) return fetchListing(signal);
  try {
    return await shared;
  } catch {
    // The prefetch lost its race (a timeout, a 5xx): recall still gets its listing.
    return fetchListing(signal);
  }
}

// Blob contents by sha. A sha names exact content, so entries never go stale; a warm instance
// reads each version of a note from GitHub once.
const blobs = new Map<string, string>();

// How many blob fetches run at once: enough that ~40 folder notes cost one round trip, few
// enough to stay polite to GitHub. Unlike readAll (search, up to 300 files), this is the
// turn-start recall path, where the blobs are a bounded, already-listed set.
const READ_CONCURRENCY = 20;

/** The contents of listed files, from the cache where possible. */
export async function readListed(files: { path: string; sha: string }[], signal?: AbortSignal) {
  const { repo } = config();
  // A fresh instance has an empty `blobs`; one query against the shared store saves it the whole
  // repo's worth of GitHub round trips (see lib/blob-store.ts for the measurement).
  let missing = files.filter((file) => !blobs.has(file.sha));
  if (missing.length) {
    const { readBlobs } = await import("./blob-store.js");
    for (const [sha, text] of await readBlobs(missing.map((file) => file.sha))) blobs.set(sha, text);
    missing = missing.filter((file) => !blobs.has(file.sha));
  }
  const fetched: { sha: string; text: string }[] = [];
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(READ_CONCURRENCY, missing.length) }, async () => {
    while (!failed && next < missing.length) {
      const file = missing[next++]!;
      try {
        const blob = await json<{ content: string }>(await github(`/repos/${repo}/git/blobs/${file.sha}`, { signal }), `Reading ${file.path}`);
        const text = Buffer.from(blob.content, "base64").toString("utf8");
        blobs.set(file.sha, text);
        fetched.push({ sha: file.sha, text });
      } catch (error) {
        // Stop handing out new fetches; fetches already in flight still settle (and cache).
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  if (fetched.length) {
    // Only what GitHub just gave us: the rest already came from the store. Not in the turn's way
    // much (300 ms cap), and a lost write is only a miss on the next cold instance.
    const { saveBlobs } = await import("./blob-store.js");
    await saveBlobs(fetched);
  }
  return files.map((file) => ({ path: file.path, content: blobs.get(file.sha)! }));
}

export async function readFile(path: string, signal?: AbortSignal): Promise<MemoryFile | null> {
  const { repo, branch } = config();
  const response = await github(`/repos/${repo}/contents/${encodePath(cleanPath(path))}?ref=${encodeURIComponent(branch)}`, {
    signal,
  });
  if (response.status === 404) return null;
  const file = await json<{ type: string; content?: string; sha: string; path: string }>(response, `Reading ${path}`);
  if (file.type !== "file") throw new Error(`${path} is a ${file.type}, not a file.`);
  return { path: file.path, sha: file.sha, content: Buffer.from(file.content ?? "", "base64").toString("utf8") };
}

// Creates or replaces a file. Passing the sha it read makes GitHub refuse the write if someone changed it since.
export async function writeFile(path: string, content: string, message: string, sha: string | undefined, signal?: AbortSignal) {
  const { repo, branch } = config();
  const response = await github(`/repos/${repo}/contents/${encodePath(cleanPath(path))}`, {
    method: "PUT",
    body: JSON.stringify({ message, content: Buffer.from(content, "utf8").toString("base64"), branch, sha }),
    signal,
  });
  if (response.status === 409 || response.status === 422) {
    const detail = await response.text();
    throw new Error(
      `GitHub refused writing ${path} (HTTP ${response.status}): ${detail}. Usually the file exists and you need the sha from reading it, or it changed since you read it; read it again and retry.`,
    );
  }
  const result = await json<{ commit: { sha: string; html_url: string } }>(response, `Writing ${path}`);
  // The tree just changed under any listing a turn is holding.
  forgetPrefetch();
  return { commit: result.commit.sha.slice(0, 7) };
}

export async function deleteFile(path: string, message: string, signal?: AbortSignal) {
  const { repo, branch } = config();
  const file = await readFile(path, signal);
  if (!file) throw new Error(`${path} doesn't exist.`);
  const response = await github(`/repos/${repo}/contents/${encodePath(cleanPath(path))}`, {
    method: "DELETE",
    body: JSON.stringify({ message, sha: file.sha, branch }),
    signal,
  });
  const result = await json<{ commit: { sha: string } }>(response, `Deleting ${path}`);
  forgetPrefetch();
  return { commit: result.commit.sha.slice(0, 7) };
}

// Recent commits, optionally for one path, so b can see how a memory changed and why.
export async function history(path: string | undefined, limit: number, signal?: AbortSignal) {
  const { repo, branch } = config();
  const query = new URLSearchParams({ sha: branch, per_page: String(limit) });
  if (path) query.set("path", cleanPath(path));
  const commits = await json<{ sha: string; commit: { message: string; author: { date: string } } }[]>(
    await github(`/repos/${repo}/commits?${query}`, { signal }),
    "Reading memory history",
  );
  return commits.map((c) => ({ commit: c.sha.slice(0, 7), date: c.commit.author.date, message: c.commit.message }));
}

// Text files b can grep. The repo is meant to stay small, so reading every file is fine.
const TEXT = /\.(md|markdown|txt|json|ya?ml|csv)$/i;
const MAX_SEARCH_FILES = 300;

export async function readAll(signal?: AbortSignal) {
  const files = (await listFiles(signal)).filter((file) => TEXT.test(file.path)).slice(0, MAX_SEARCH_FILES);
  // A few at a time, so a search doesn't trip GitHub's secondary rate limits.
  const read: (MemoryFile | null)[] = [];
  for (let i = 0; i < files.length; i += 10) {
    read.push(...(await Promise.all(files.slice(i, i + 10).map((file) => readFile(file.path, signal)))));
  }
  return read.filter((file): file is MemoryFile => file !== null);
}
