import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

type Row = Record<string, unknown>;

type StubConfig = {
  throwOn?: boolean | string;
  selectRows?: Row[];
  statsRows?: Row[];
};

type StubState = {
  cfg: StubConfig;
  queries: { sql: string; params: unknown[] }[];
};

const state: StubState = { cfg: {}, queries: [] };
(globalThis as any).__recallUseStub = state;

function resetStub(cfg: StubConfig = {}) {
  state.cfg = cfg;
  state.queries.length = 0;
}

const dbStubSource = `
export async function db() {
  const s = globalThis.__recallUseStub;
  return {
    async query(sql, params = []) {
      s.queries.push({ sql, params });
      if (s.cfg.throwOn === true || (typeof s.cfg.throwOn === "string" && sql.includes(s.cfg.throwOn))) {
        throw new Error("db unavailable");
      }
      if (sql.includes("SELECT id, path, line, snippet FROM b_recall_use")) return { rows: s.cfg.selectRows ?? [] };
      if (sql.includes("GROUP BY path, line, snippet")) return { rows: s.cfg.statsRows ?? [] };
      return { rows: [] };
    },
  };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/(^|\/)db\.(js|ts)$/.test(specifier)) return { url: "recall-use-test:db", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "recall-use-test:db") return { format: "module", source: dbStubSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { recordInjected, recordUsed, stats, reconcile } = await import("../agent/lib/recall-use.ts");

async function captureErrors<T>(run: () => Promise<T>) {
  const errors: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    return { result: await run(), errors };
  } finally {
    console.error = originalError;
  }
}

test("recordInjected issues one multi-row insert with six params per chunk and truncates the snippet", async () => {
  resetStub();
  await recordInjected({
    operationId: "op-1",
    sessionId: "session-1",
    app: "slack",
    chunks: [
      { path: "notes/lights.md", line: 2, text: "x".repeat(400) },
      { path: "notes/porch.md", line: 5, text: "the lanterns glow on the porch" },
    ],
  });
  assert.equal(state.queries.length, 1);
  const { sql, params } = state.queries[0]!;
  assert.ok(sql.includes("INSERT INTO b_recall_use (operation_id, session_id, app, path, line, snippet)"));
  assert.equal(params.length, 12);
  assert.deepEqual(params.slice(0, 5), ["op-1", "session-1", "slack", "notes/lights.md", 2]);
  assert.equal((params[5] as string).length, 300);
  assert.deepEqual(params.slice(6), ["op-1", "session-1", "slack", "notes/porch.md", 5, "the lanterns glow on the porch"]);
});

test("recordInjected with zero chunks writes nothing", async () => {
  resetStub();
  await recordInjected({ sessionId: "session-1", chunks: [] });
  assert.equal(state.queries.length, 0);
});

test("a throwing db is swallowed by recordInjected with at most one error log", async () => {
  resetStub({ throwOn: true });
  const { errors } = await captureErrors(() =>
    recordInjected({ operationId: "op-1", sessionId: "session-1", chunks: [{ path: "notes/lights.md", line: 2, text: "lanterns" }] }),
  );
  assert.ok(errors.length <= 1);
  assert.equal(errors.length, 1);
});

test("recordUsed marks a row used when a four-word fragment appears in the turn text", async () => {
  resetStub({ selectRows: [{ id: 7, path: "notes/lights.md", line: 2, snippet: "- The lanterns glow on the porch every evening." }] });
  await recordUsed({
    operationId: "op-1",
    sessionId: "session-1",
    text: "I saw that the lanterns glow on the porch tonight.",
  });
  const updates = state.queries.filter((q) => q.sql.includes("UPDATE b_recall_use"));
  assert.equal(updates.length, 1);
  assert.ok(updates[0]!.sql.includes("unnest($1::bigint[], $2::text[])"));
  assert.ok(updates[0]!.sql.includes("matched_by = u.by"));
  assert.deepEqual(updates[0]!.params, [[7], ["shingle"]]);
});

test("a path:line citation in the turn text marks the row as citation", async () => {
  resetStub({ selectRows: [{ id: 9, path: "notes/lights.md", line: 2, snippet: "- Coats are stored in the hallway closet." }] });
  await recordUsed({ operationId: "op-1", sessionId: "session-1", text: "see notes/lights.md:2 for that" });
  const updates = state.queries.filter((q) => q.sql.includes("UPDATE b_recall_use"));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]!.params, [[9], ["citation"]]);
});

test("reconcile delegates to recordUsed for a matching turn", async () => {
  resetStub({ selectRows: [{ id: 11, path: "notes/lights.md", line: 2, snippet: "- The lanterns glow on the porch every evening." }] });
  await reconcile({ operationId: "op-1", sessionId: "session-1", text: "the lanterns glow on the porch again" });
  const updates = state.queries.filter((q) => q.sql.includes("UPDATE b_recall_use"));
  assert.deepEqual(updates[0]?.params, [[11], ["shingle"]]);
});

test("no match means no update query at all", async () => {
  resetStub({ selectRows: [{ id: 7, path: "notes/lights.md", line: 2, snippet: "- The lanterns glow on the porch every evening." }] });
  await recordUsed({ operationId: "op-1", sessionId: "session-1", text: "unrelated words about something else entirely" });
  assert.equal(
    state.queries.some((q) => q.sql.includes("UPDATE b_recall_use")),
    false,
  );
});

test("stats maps rows and computes rate, caps the limit, and returns empty on a db failure", async () => {
  resetStub({
    statsRows: [
      { path: "notes/lights.md", line: 2, snippet: "- the lanterns glow on the porch", injected: 4, used: 3 },
      { path: "notes/porch.md", line: 5, snippet: "- coats in the closet", injected: "3", used: 0 },
    ],
  });
  const rows = await stats({ direction: "top" });
  assert.deepEqual(rows, [
    { path: "notes/lights.md", line: 2, snippet: "- the lanterns glow on the porch", injected: 4, used: 3, rate: 0.75 },
    { path: "notes/porch.md", line: 5, snippet: "- coats in the closet", injected: 3, used: 0, rate: 0 },
  ]);
  assert.equal(state.queries.at(-1)?.params[0], 10);
  await stats({ direction: "bottom", limit: 999 });
  assert.equal(state.queries.at(-1)?.params[0], 50);

  resetStub({ throwOn: true });
  const { result, errors } = await captureErrors(() => stats({ direction: "top" }));
  assert.deepEqual(result, []);
  assert.ok(errors.length <= 1);
});
