import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// The real memory repo against a stubbed GitHub: what matters here is how many tree listings a turn
// asks for and which listing it is allowed to read, not the HTTP.
process.env.B_MEMORY_REPO = "lordbagel42/memory-fixture";
process.env.B_MEMORY_BRANCH = "main";

const state = { requests: 0, failNext: false };
const tree = {
  tree: [
    { path: "README.md", type: "blob", size: 10, sha: "sha-readme" },
    { path: "lessons.md", type: "blob", size: 20, sha: "sha-lessons" },
    { path: "people/U1.md", type: "blob", size: 30, sha: "sha-u1" },
    { path: ".github/workflows/build.yml", type: "blob", size: 40, sha: "sha-dot" },
    { path: "notes", type: "tree", sha: "sha-tree" },
  ],
  truncated: false,
};
const listing = ["README.md", "lessons.md", "people/U1.md"];

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (!url.includes("/git/trees/")) {
    if (init?.method !== "PUT") throw new Error(`unexpected fetch ${url}`);
    return Response.json({ commit: { sha: "abcdef1234567890", html_url: "https://github.com/fixture" } });
  }
  assert.equal(url, "https://api.github.com/repos/lordbagel42/memory-fixture/git/trees/main?recursive=1");
  state.requests += 1;
  if (state.failNext) {
    state.failNext = false;
    throw new Error("socket hang up");
  }
  return Response.json(tree);
}) as typeof fetch;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@vercel/connect") return { url: "memory-repo-test:connect", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== "memory-repo-test:connect") return next(url, context);
    return { format: "module", shortCircuit: true, source: "export const getToken = async () => 'stub';" };
  },
});

const { listFiles, prefetchFiles, writeFile } = await import("../agent/lib/memory-repo.ts");
// A few real turns, so the prefetch's own import and fetch settle without any await of it.
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("the turn's listing starts at turn start, and every reader in the turn shares it", async () => {
  const before = state.requests;
  prefetchFiles("turn-a");
  await settle();
  assert.equal(state.requests, before + 1, "the prefetch is one request, made before recall asks");

  const [first, second] = await Promise.all([listFiles(), listFiles()]);
  assert.deepEqual(first.map((file) => file.path), listing);
  assert.deepEqual(second, first);
  assert.equal(state.requests, before + 1, "recall reads the prefetched listing instead of asking again");

  prefetchFiles("turn-a");
  await settle();
  await listFiles();
  assert.equal(state.requests, before + 1, "one listing per turn, however often it is kicked");
});

test("the next turn replaces the listing, and a write drops it so the next read is the new tree", async () => {
  const before = state.requests;
  prefetchFiles("turn-b1");
  await settle();
  await listFiles();
  assert.equal(state.requests, before + 1);

  prefetchFiles("turn-b2");
  await settle();
  await listFiles();
  assert.equal(state.requests, before + 2, "a new turn starts its own listing");

  await writeFile("lessons.md", "edited", "test: edit", undefined);
  await listFiles();
  assert.equal(state.requests, before + 3, "a write invalidates the listing the turn was holding");
});

test("a listing nobody asked for is never served once it is stale", async (t) => {
  const before = state.requests;
  t.mock.timers.enable({ apis: ["Date"] });
  prefetchFiles("turn-c");
  await settle();
  t.mock.timers.tick(6_000);
  await listFiles();
  assert.equal(state.requests, before + 2, "past the freshness window recall reads the tree itself");
});

test("a prefetch that dies costs recall one extra request, not its listing", async () => {
  const before = state.requests;
  state.failNext = true;
  prefetchFiles("turn-d");
  await settle();
  assert.equal(state.requests, before + 1, "the prefetch was attempted");
  const files = await listFiles();
  assert.deepEqual(files.map((file) => file.path), listing);
  assert.equal(state.requests, before + 2, "recall fetched its own listing after the prefetch failed");
});

test("a prefetch with no memory repo configured neither throws nor poisons the next read", async () => {
  const before = state.requests;
  const saved = process.env.B_MEMORY_REPO;
  delete process.env.B_MEMORY_REPO;
  assert.doesNotThrow(() => prefetchFiles("turn-e"));
  await settle();
  await assert.rejects(listFiles(), /Memory isn't configured/);
  assert.equal(state.requests, before, "nothing was asked of GitHub");
  process.env.B_MEMORY_REPO = saved;
  assert.deepEqual((await listFiles()).map((file) => file.path), listing);
  assert.equal(state.requests, before + 1);
});
