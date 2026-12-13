// Offline check of the model resolver's model_select timing line: the real defineDynamic
// callback from agent.ts, driven with a fake ctx (a guest, so dispatchModel returns null
// before any memo/DB work). One line per turn, ids and numbers only, and a logging failure
// never changes what the resolver returns.
import assert from "node:assert/strict";
import { test } from "node:test";

import agent from "../agent/agent.ts";
import { beginTurn, endTurn } from "../agent/lib/turn-clock.ts";

// Hermetic suite: the resolver reads `B_ULTRAFAST_OFF_UNTIL` from `process.env` on
// every call, and on Vercel the build environment carries the project's production
// env vars — so an ambient kill switch must not change what these tests assert.
// Clear it before any test runs; the gate test below sets (and restores) its own.
delete process.env.B_ULTRAFAST_OFF_UNTIL;

// eve keeps the defineDynamic function on its sentinel under this cross-instance symbol;
// there is no public evaluator export on the eve/models entry.
const resolveModel = (agent as { model: Record<symbol, (ctx: never) => Promise<Record<string, unknown>>> }).model[
  Symbol.for("eve.dynamic")
];

type FakeCtxOptions = {
  sessionId: string;
  turnId: string;
  via?: string;
  messages?: unknown[];
};

function fakeCtx({ sessionId, turnId, via, messages }: FakeCtxOptions): never {
  return {
    session: {
      id: sessionId,
      auth: {
        current: {
          authenticator: "slack",
          principalId: "guest-1",
          attributes: { role: "guest", ...(via ? { via } : {}) },
        },
      },
    },
    turn: { id: turnId, status: "running", input: [] },
    messages: async () => messages ?? [{ role: "user", content: "hi" }],
    memo: async (_key: unknown, fn: (occurrence: never) => unknown) => fn({} as never),
  } as never;
}

async function captureLogs(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await run();
  } finally {
    console.log = original;
  }
  return lines;
}

function modelSelectLines(lines: string[]): Record<string, unknown>[] {
  return lines
    .filter((line) => line.startsWith("model_select "))
    .map((line) => JSON.parse(line.slice("model_select ".length)) as Record<string, unknown>);
}

const PHASES = ["import", "dispatch", "messages", "wrap"] as const;

test("suite starts hermetic: B_ULTRAFAST_OFF_UNTIL is unset", () => {
  // If the delete at the top of this file goes away, this fails on purpose on any
  // machine that happens to carry the production kill switch, instead of the
  // resolver tests below silently asserting against the ambient env.
  assert.equal(process.env.B_ULTRAFAST_OFF_UNTIL, undefined);
});

test("logs one model_select per turn on the first resolver call, with the turn offset", async () => {
  const ctx = fakeCtx({ sessionId: "select-session-a", turnId: "select-turn-a" });
  beginTurn("select-session-a", "select-turn-a");
  let first: Record<string, unknown> | undefined;
  let second: Record<string, unknown> | undefined;
  const lines = await captureLogs(async () => {
    first = await resolveModel(ctx);
    // A second step in the same turn resolves again but must not log again.
    second = await resolveModel(ctx);
  });
  endTurn("select-session-a", "select-turn-a");

  const logged = modelSelectLines(lines);
  assert.equal(logged.length, 1);
  const parsed = logged[0]!;
  assert.equal(typeof parsed.at, "number");
  assert.ok((parsed.at as number) >= 0);
  assert.equal(parsed.model, "fireworks");
  assert.equal(parsed.session, "select-session-a");
  assert.equal(parsed.turn, "select-turn-a");
  for (const phase of PHASES) {
    assert.equal(typeof parsed[phase], "number", phase);
    assert.ok((parsed[phase] as number) >= 0, phase);
  }
  assert.equal(typeof parsed.ms, "number");
  const phaseTotal = PHASES.reduce((sum, phase) => sum + (parsed[phase] as number), 0);
  assert.ok(phaseTotal <= (parsed.ms as number));

  // Behaviour is unchanged on both calls: the wrapped fireworks model, no reasoning.
  for (const result of [first!, second!]) {
    assert.equal((result.model as { modelId?: string }).modelId, "vmc/fireworks");
    assert.equal(result.reasoning, "none");
    assert.equal(result.modelContextWindowTokens, 1_000_000);
  }
});

test("omits `at` when the turn start is unknown, and a new turn logs again", async () => {
  const lines = await captureLogs(async () => {
    await resolveModel(fakeCtx({ sessionId: "select-session-b", turnId: "select-turn-b1" }));
    await resolveModel(fakeCtx({ sessionId: "select-session-b", turnId: "select-turn-b2" }));
  });
  const logged = modelSelectLines(lines);
  assert.equal(logged.length, 2);
  assert.deepEqual(Object.keys(logged[0]!).sort(), ["dispatch", "import", "messages", "model", "ms", "session", "turn", "wrap"]);
  assert.equal(logged[1]!.turn, "select-turn-b2");
});

test("the worker branch logs deepseek without messages or wrap time", async () => {
  const lines = await captureLogs(async () => {
    const result = await resolveModel(
      fakeCtx({ sessionId: "select-session-c", turnId: "select-turn-c", via: "worker" }),
    );
    assert.equal(result.model, "deepseek/deepseek-v4.1-flash");
    assert.equal(result.reasoning, "provider-default");
  });
  const logged = modelSelectLines(lines);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.model, "deepseek");
  assert.equal(logged[0]!.messages, 0);
  assert.equal(logged[0]!.wrap, 0);
});

test("an ultrafast opt-out in the messages logs deepseek after the messages phase", async () => {
  const lines = await captureLogs(async () => {
    const result = await resolveModel(
      fakeCtx({
        sessionId: "select-session-d",
        turnId: "select-turn-d",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "tool-call", toolName: "ultrafast", input: { on: false } }] },
        ],
      }),
    );
    assert.equal(result.model, "deepseek/deepseek-v4.1-flash");
    assert.equal(result.reasoning, "none");
  });
  const logged = modelSelectLines(lines);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.model, "deepseek");
  assert.equal(logged[0]!.wrap, 0);
});

test("the global off-until gate logs deepseek with ultrafast:off-until and the deadline", async () => {
  const offUntil = Date.now() + 60_000;
  const previousEnv = process.env.B_ULTRAFAST_OFF_UNTIL;
  process.env.B_ULTRAFAST_OFF_UNTIL = String(offUntil);
  let lines: string[] = [];
  try {
    beginTurn("select-session-f", "select-turn-f");
    lines = await captureLogs(async () => {
      const result = await resolveModel(fakeCtx({ sessionId: "select-session-f", turnId: "select-turn-f" }));
      assert.equal(result.model, "deepseek/deepseek-v4.1-flash");
      assert.equal(result.reasoning, "none");
    });
    endTurn("select-session-f", "select-turn-f");
  } finally {
    if (previousEnv === undefined) delete process.env.B_ULTRAFAST_OFF_UNTIL;
    else process.env.B_ULTRAFAST_OFF_UNTIL = previousEnv;
  }
  const logged = modelSelectLines(lines!);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.model, "deepseek");
  assert.equal(logged[0]!.ultrafast, "off-until");
  assert.equal(logged[0]!.offUntil, offUntil);
  assert.equal(logged[0]!.session, "select-session-f");
  assert.equal(logged[0]!.turn, "select-turn-f");
});

test("a throwing console.log never breaks the resolver or changes its result", async () => {
  const original = console.log;
  console.log = () => {
    throw new Error("logs are down");
  };
  try {
    const result = await resolveModel(fakeCtx({ sessionId: "select-session-e", turnId: "select-turn-e" }));
    assert.equal((result.model as { modelId?: string }).modelId, "vmc/fireworks");
    assert.equal(result.reasoning, "none");
  } finally {
    console.log = original;
  }
});
