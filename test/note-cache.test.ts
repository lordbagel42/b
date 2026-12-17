import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// The store against a fake pool: what matters here is that a batch is one query each way, that a
// sha's text comes back exactly as it went in, and that no Postgres problem can fail a recall.

type Row = { sha: string; text: string };
const state = {
  rows: new Map<string, string>(),
  readQueries: 0,
  writeQueries: 0,
  failReads: false,
  failWrites: false,
};

const fakePool = {
  async query(text: string, values?: unknown[]) {
    if (text.startsWith("select")) {
      state.readQueries += 1;
      if (state.failReads) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      const shas = (values?.[0] ?? []) as string[];
      const rows: Row[] = shas.filter((sha) => state.rows.has(sha)).map((sha) => ({ sha, text: state.rows.get(sha)! }));
      return { rows };
    }
    if (text.startsWith("insert")) {
      state.writeQueries += 1;
      if (state.failWrites) throw new Error("deadlock detected");
      const [shas, texts] = values as [string[], string[]];
      shas.forEach((sha, index) => {
        if (!state.rows.has(sha)) state.rows.set(sha, texts[index]!);
      });
      return { rows: [] };
    }
    // The schema.
    return { rows: [] };
  },
};

(globalThis as { __bTestPool?: unknown }).__bTestPool = fakePool;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../db.js" && String(context.parentURL).includes("note-cache")) {
      return { url: "note-cache-test:db", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== "note-cache-test:db") return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: `export const db = async () => globalThis.__bTestPool;`,
    };
  },
});

const { readBlobs, saveBlobs } = await import("../agent/lib/memory/note-cache.ts");

test("a batch of shas is one query, and every text comes back as it went in", async () => {
  const entries = [
    { sha: "sha-one", text: "# one\nwith a line\n" },
    { sha: "sha-two", text: "# two" },
  ];
  state.readQueries = 0;
  state.writeQueries = 0;
  await saveBlobs(entries);
  assert.equal(state.writeQueries, 1, "one insert for the whole batch");

  const found = await readBlobs(["sha-one", "sha-two", "sha-gone"]);
  assert.equal(state.readQueries, 1, "one select for the whole batch");
  assert.equal(found.get("sha-one"), entries[0]!.text);
  assert.equal(found.get("sha-two"), entries[1]!.text);
  assert.equal(found.has("sha-gone"), false, "a sha nobody stored is absent, not empty");
});

test("a sha already stored is never overwritten", async () => {
  await saveBlobs([{ sha: "sha-one", text: "different bytes" }]);
  assert.equal((await readBlobs(["sha-one"])).get("sha-one"), "# one\nwith a line\n");
});

test("an empty batch asks nothing", async () => {
  state.readQueries = 0;
  state.writeQueries = 0;
  await saveBlobs([]);
  assert.deepEqual((await readBlobs([])).size, 0);
  assert.equal(state.readQueries + state.writeQueries, 0);
});

test("a Postgres that refuses the read is an empty cache, not a failed recall", async () => {
  state.failReads = true;
  try {
    const found = await readBlobs(["sha-one"]);
    assert.equal(found.size, 0);
  } finally {
    state.failReads = false;
  }
});

test("a Postgres that refuses the write is a miss next turn, not a failed recall", async () => {
  state.failWrites = true;
  try {
    await saveBlobs([{ sha: "sha-three", text: "# three" }]);
  } finally {
    state.failWrites = false;
  }
  assert.equal(state.rows.has("sha-three"), false);
  assert.equal((await readBlobs(["sha-one"])).get("sha-one"), "# one\nwith a line\n", "the store still serves the rest");
});
