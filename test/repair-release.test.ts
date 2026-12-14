import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { archive, deployment, head, paths, prepare, publish, read } from "../repair/release.js";

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
process.env.VERCEL_OIDC_TOKEN = `${b64({ alg: "none" })}.${b64({ exp: 9999999999, project_id: "p", owner_id: "t" })}.x`;
process.env.B_REPAIR_VERCEL_READ_TOKEN = "read-test";

const base = "a".repeat(40);
const candidate = "b".repeat(40);
const tree = {
  sha: "c".repeat(40),
  truncated: false,
  tree: [
    { path: "src", type: "tree", mode: "040000" },
    { path: "src/a.ts", type: "blob", mode: "100644", sha: "d".repeat(40) },
    { path: "run", type: "blob", mode: "100755" },
    { path: "link", type: "blob", mode: "120000" },
    { path: "module", type: "commit", mode: "160000" },
  ],
};
const commit = { sha: candidate, parents: [{ sha: base }] };
const main = { object: { sha: base } };
const calls: { route: string; body?: object }[] = [];
const replies: (object | Response)[] = [];

beforeEach(() => {
  calls.length = replies.length = 0;
});

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const auth = new Headers(init?.headers).get("authorization");
  if (url.hostname === "api.vercel.com") {
    if (!url.pathname.includes("/deployments")) return Response.json({ token: "app-test", expiresAt: Date.now() + 3600000 });
    assert.equal(auth, "Bearer read-test");
    assert.equal(url.searchParams.get("slug"), "raygen");
  } else if (url.hostname === "codeload.github.com") {
    assert.equal(auth, null);
    assert.equal(init?.redirect, "error");
  } else {
    assert.equal(url.hostname, "api.github.com");
    assert.ok(url.pathname.startsWith("/repos/lordbagel42/b/"));
    assert.equal(auth, "Bearer app-test");
    if (url.pathname.includes("/tarball/")) assert.equal(init?.redirect, "manual");
  }
  const route = `${init?.method ?? "GET"} ${url.pathname.replace("/repos/lordbagel42/b/", "")}${url.search}`;
  calls.push({ route, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  const reply = replies.shift();
  assert.ok(reply, `unexpected ${route}`);
  return reply instanceof Response ? reply : Response.json(reply);
};

test("reads regular files from the recursive tree pinned to main's SHA", async () => {
  replies.push(main, tree, tree, { encoding: "base64", content: Buffer.from("héllo\n").toString("base64") });
  assert.equal(await head(), base);
  assert.deepEqual(await paths(base), ["src/a.ts", "run"]);
  assert.equal(await read(base, "src/a.ts"), "héllo\n");
  assert.deepEqual(
    calls.map((c) => c.route),
    ["GET git/ref/heads/main", `GET git/trees/${base}?recursive=1`, `GET git/trees/${base}?recursive=1`, `GET git/blobs/${"d".repeat(40)}`],
  );
  replies.push(tree, { ...tree, truncated: true });
  await assert.rejects(read(base, "link"), /regular/);
  await assert.rejects(paths(base), /incomplete/);
  await assert.rejects(archive("main"), /invalid revision/);
});

test("downloads only the exact GitHub archive without forwarding app credentials", async () => {
  const url = `https://codeload.github.com/lordbagel42/b/legacy.tar.gz/${candidate}`;
  const data = gzipSync("test");
  replies.push(Response.redirect(url, 302), new Response(data));
  assert.deepEqual(await archive(candidate), data);
  assert.equal(calls[0].route, `GET tarball/${candidate}`);
  for (const bad of [url.replace(candidate, base), url.replace("github.com", "example.org")]) {
    replies.push(Response.redirect(bad, 302));
    await assert.rejects(archive(candidate), /unexpected archive/);
  }
});

test("prepare overlays files in one single-parent commit without touching refs", async () => {
  const next = "e".repeat(40);
  replies.push({ ...tree, sha: base }, { tree: { sha: tree.sha } }, { sha: next }, commit);
  assert.equal(await prepare(base, { run: "updated", "test/new.ts": "new" }, "42"), candidate);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].route, `GET git/commits/${base}`);
  assert.deepEqual(calls.slice(2), [
    {
      route: "POST git/trees",
      body: {
        base_tree: tree.sha,
        tree: [
          { path: "run", type: "blob", mode: "100755", content: "updated" },
          { path: "test/new.ts", type: "blob", mode: "100644", content: "new" },
        ],
      },
    },
    { route: "POST git/commits", body: { parents: [base], tree: next, message: "fix(reports): 42" } },
  ]);
  for (const path of ["../escape", "src", "link", "module/file"]) {
    replies.push(tree);
    await assert.rejects(prepare(base, { [path]: "bad" }, "42"), /invalid|not a regular/);
  }
});

test("publish checks ancestry and current main before a non-force update and surfaces ref races", async () => {
  replies.push({ ...commit, parents: [...commit.parents, { sha: tree.sha }] }, commit, { object: { sha: tree.sha } });
  await assert.rejects(publish(base, candidate), /unsafe/);
  await assert.rejects(publish(base, candidate), /main moved/);
  assert.equal(
    calls.some((c) => c.route.startsWith("PATCH")),
    false,
  );
  replies.push(commit, main, new Response(null, { status: 422 }), commit, main, { object: { sha: candidate } });
  await assert.rejects(publish(base, candidate), /422/);
  await publish(base, candidate);
  assert.deepEqual(calls.at(-1), { route: "PATCH git/refs/heads/main", body: { force: false, sha: candidate } });
});

test("the single Vercel status confirms only the revision running the production cron", async (t) => {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = { VERCEL_OIDC_TOKEN: env.VERCEL_OIDC_TOKEN, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: candidate };
  const success = { statuses: [{ context: "Vercel", state: "success" }] };
  replies.push(success, { statuses: [] }, { statuses: [{ context: "Vercel", state: "failure" }] }, success, success);
  assert.equal(await deployment(candidate), "live");
  assert.equal(await deployment(candidate), "pending");
  assert.equal(await deployment(candidate), "failed");
  assert.equal(await deployment(base), "pending");
  process.env.VERCEL_ENV = "preview";
  assert.equal(await deployment(candidate), "pending");
});

test("only the exact SHA serving production is live; READY alone and unrelated failures are pending", async () => {
  const serving = {
    name: "b",
    projectId: "prj_b",
    target: "production",
    readyState: "READY",
    alias: ["b.raygen.dev"],
    meta: { githubCommitSha: candidate },
  };
  replies.push(serving);
  assert.equal(await deployment(candidate), "live");
  assert.equal(calls[0].route, "GET /v13/deployments/b.raygen.dev?slug=raygen");
  const old = { ...serving, meta: { githubCommitSha: base } };
  for (const current of [old, { ...serving, alias: [] }, { ...serving, target: "preview" }]) {
    replies.push(current, { deployments: [serving] });
    assert.equal(await deployment(candidate), "pending");
  }
  replies.push(old, { deployments: [{ ...old, readyState: "ERROR" }] });
  assert.equal(await deployment(candidate), "pending");
  for (const readyState of ["ERROR", "CANCELED"]) {
    replies.push(old, { deployments: [{ ...serving, readyState }] });
    assert.equal(await deployment(candidate), "failed");
  }
  assert.match(calls.at(-1)!.route, new RegExp(`projectId=prj_b&target=production&meta-githubCommitSha=${candidate}`));
});
