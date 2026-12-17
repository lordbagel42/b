// Offline check of the model resolver's model_select timing line: the real defineDynamic
// callback from agent.ts, driven with a fake ctx (a guest, so dispatchModel returns null
// before any memo/DB work). One line per turn, ids and numbers only, and a logging failure
// never changes what the resolver returns.
import assert from "node:assert/strict";
import { test } from "node:test";

import { beginTurn, endTurn, workloadOf } from "../agent/lib/models/turn-clock.ts";

// Hermetic suite: the resolver reads `B_ULTRAFAST_OFF_UNTIL` from `process.env` on
// every call, and on Vercel the build environment carries the project's production
// env vars — so an ambient kill switch must not change what these tests assert.
// Clear it before any test runs; the gate test below sets (and restores) its own.
delete process.env.B_ULTRAFAST_OFF_UNTIL;

// lib/owner.ts reads the owner's id when it loads, so it is set before agent.ts is imported.
// Only the pinned-line tests below use an owner; every other ctx here is a guest.
const OWNER = "UOFFLINE";
process.env.B_OWNER_SLACK_ID = OWNER;
const { default: agent } = await import("../agent/agent.ts");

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
    const result = await resolveModel(fakeCtx({ sessionId: "select-session-c", turnId: "select-turn-c", via: "worker" }));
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

// --- The three log lines, pinned ---
// Dashboards parse model_select, model_fallback and model_ttft, so these compare whole lines:
// key order, which keys are present, and every value. The clock is the test's own, advanced at
// known points, so each phase has an exact value.

const DEEPSEEK = "deepseek/deepseek-v4.1-flash";
const FIREWORKS = "vmc/fireworks";
const T0 = 1_800_000_000_000;

let clock: number | undefined;
const tick = (ms: number) => {
  if (clock !== undefined) clock += ms;
};

async function withClock(run: () => Promise<void>): Promise<void> {
  const realNow = Date.now;
  clock = T0;
  Date.now = () => clock!;
  try {
    await run();
  } finally {
    Date.now = realNow;
    clock = undefined;
  }
}

const guest = { authenticator: "slack", principalId: "guest-1", attributes: { role: "guest" } as Record<string, unknown> };
const ownerVia = (via: string) => ({ authenticator: "slack", principalId: OWNER, attributes: { role: "owner", via } });
const scheduleAuth = { authenticator: "app", principalId: "eve:app", principalType: "runtime", attributes: {} };

type TimedCtxOptions = {
  sessionId?: string;
  turnId?: string;
  rootSessionId?: string;
  auth?: { authenticator: string; principalId: string; attributes: Record<string, unknown> };
  schedule?: string;
  messages?: unknown[];
  /** The turn's one text, the words an instant command is looked up for. */
  said?: string;
  /** What the instant-command lookup returns (lib/abilities/dispatch.ts); only an owner's eval or routine turn asks. */
  phrase?: { slug: string; args: Record<string, unknown>; reply: string };
};

// Where the clock moves: 5 ms on the first read of ctx.session (the resolver has started its
// timer and nothing else, so this lands in `import`), 20 ms in the instant-command lookup
// (`dispatch`), 30 ms in ctx.messages() (`messages`, or `dispatch` when a command matched and
// dispatch read the messages itself), and 7 ms per model the fake provider builds (`wrap`).
function timedCtx(options: TimedCtxOptions) {
  const session = {
    ...(options.sessionId !== undefined ? { id: options.sessionId } : {}),
    ...(options.rootSessionId ? { parent: { rootSessionId: options.rootSessionId } } : {}),
    ...(options.schedule ? { schedule: { definition: options.schedule } } : {}),
    auth: { current: options.auth ?? guest },
  };
  const calls = { messages: 0 };
  let sessionRead = false;
  const ctx = {
    get session() {
      if (!sessionRead) tick(5);
      sessionRead = true;
      return session;
    },
    turn:
      options.turnId !== undefined
        ? { id: options.turnId, status: "running", input: options.said ? [{ kind: "text", text: options.said }] : [] }
        : undefined,
    messages: async () => {
      calls.messages += 1;
      tick(30);
      return options.messages ?? [{ role: "user", content: "hi" }];
    },
    memo: async () => {
      tick(20);
      return options.phrase ?? null;
    },
  };
  return { ctx: ctx as never, calls };
}

type FakeStreamModel = {
  specificationVersion: "v4";
  provider: string;
  modelId: string;
  supportedUrls: Record<string, RegExp[]>;
  doStream: (options: unknown) => Promise<{ stream: ReadableStream<unknown> }>;
  doGenerate: (options: unknown) => Promise<unknown>;
};

const textStream = () =>
  new ReadableStream<unknown>({
    start(controller) {
      controller.enqueue({ type: "text-delta", delta: "hi" });
      controller.close();
    },
  });

// The resolver builds its models through globalThis.AI_SDK_DEFAULT_PROVIDER, the same hook eve
// uses, so a fake provider here stands in for the gateway. `primary` is what the Fireworks model
// does with a stream call; the DeepSeek fallback takes 22 ms and then streams.
async function withProvider(primary: FakeStreamModel["doStream"], run: () => Promise<void>): Promise<void> {
  const globals = globalThis as { AI_SDK_DEFAULT_PROVIDER?: unknown };
  const previous = globals.AI_SDK_DEFAULT_PROVIDER;
  globals.AI_SDK_DEFAULT_PROVIDER = {
    languageModel(modelId: string): FakeStreamModel {
      tick(7);
      const isPrimary = modelId === FIREWORKS;
      return {
        specificationVersion: "v4",
        provider: "fake-gateway",
        modelId,
        supportedUrls: {},
        doStream: isPrimary
          ? primary
          : async () => {
              tick(22);
              return { stream: textStream() };
            },
        doGenerate: async () => {
          tick(isPrimary ? 11 : 22);
          if (isPrimary) throw new Error("primary generate failed");
          return { content: [{ type: "text", text: "generated" }], finishReason: "stop", usage: {}, warnings: [] };
        },
      };
    },
  };
  try {
    await run();
  } finally {
    globals.AI_SDK_DEFAULT_PROVIDER = previous;
  }
}

const primaryStreams = async () => ({ stream: textStream() });
const primaryErrors = async () => {
  tick(11);
  throw new Error("primary stream failed");
};
// The watchdog reads the clock right after the call starts, so a jump past its 4000 ms budget
// trips it at once, with no real waiting.
const primaryStalls = () => {
  tick(5000);
  return new Promise<never>(() => {});
};

const selectLines = (lines: string[]) => lines.filter((line) => line.startsWith("model_select "));

test("model_select, whole line: every phase reached, with the turn offset", async () => {
  await withClock(() =>
    withProvider(primaryStreams, async () => {
      beginTurn("pin-session-a", "pin-turn-a");
      tick(100);
      // The owner's eval turn is one dispatch looks up (20 ms, no match). A thank-you is a turn
      // recall skips, so the resolver leaves the BGE worker alone.
      const { ctx, calls } = timedCtx({ sessionId: "pin-session-a", turnId: "pin-turn-a", auth: ownerVia("eval"), said: "thanks" });
      let result: Record<string, unknown> = {};
      const lines = await captureLogs(async () => {
        result = await resolveModel(ctx);
      });
      // `at` is read once the session and turn ids are known, 5 ms after the timer started.
      assert.deepEqual(lines, [
        'model_select {"at":105,"ms":69,"import":5,"dispatch":20,"messages":30,"wrap":14,"model":"fireworks","session":"pin-session-a","turn":"pin-turn-a"}',
      ]);
      assert.equal(calls.messages, 1);
      assert.deepEqual(Object.keys(result), ["model", "modelContextWindowTokens", "modelOptions", "reasoning"]);
      assert.equal((result.model as { modelId?: string }).modelId, FIREWORKS);
      assert.equal(result.modelContextWindowTokens, 1_000_000);
      assert.deepEqual(result.modelOptions, { providerOptions: { fireworks: { prompt_cache_key: "pin-session-a" } } });
      assert.equal(result.reasoning, "none");
      endTurn("pin-session-a", "pin-turn-a");
    }),
  );
});

test("model_select, whole line: no `at` key when the turn start is unknown", async () => {
  await withClock(() =>
    withProvider(primaryStreams, async () => {
      const { ctx } = timedCtx({ sessionId: "pin-session-b", turnId: "pin-turn-b" });
      const lines = await captureLogs(() => resolveModel(ctx));
      assert.deepEqual(lines, [
        'model_select {"ms":49,"import":5,"dispatch":0,"messages":30,"wrap":14,"model":"fireworks","session":"pin-session-b","turn":"pin-turn-b"}',
      ]);
    }),
  );
});

test("model_select, whole line: a worker stops after dispatch, so messages and wrap log 0", async () => {
  await withClock(async () => {
    const { ctx, calls } = timedCtx({ sessionId: "pin-session-c", turnId: "pin-turn-c", auth: ownerVia("worker") });
    let result: Record<string, unknown> = {};
    const lines = await captureLogs(async () => {
      result = await resolveModel(ctx);
    });
    assert.deepEqual(lines, [
      'model_select {"ms":5,"import":5,"dispatch":0,"messages":0,"wrap":0,"model":"deepseek","session":"pin-session-c","turn":"pin-turn-c"}',
    ]);
    assert.deepEqual(result, { model: DEEPSEEK, reasoning: "provider-default" });
    // A worker's model is chosen without reading its messages.
    assert.equal(calls.messages, 0);
  });
});

test("model_select, whole line: an instant command logs `dispatch` and its time, nothing after", async () => {
  await withClock(async () => {
    const { ctx } = timedCtx({
      sessionId: "pin-session-d",
      turnId: "pin-turn-d",
      auth: ownerVia("eval"),
      said: "lights on",
      phrase: { slug: "lights_on", args: {}, reply: "On." },
    });
    let result: Record<string, unknown> = {};
    const lines = await captureLogs(async () => {
      result = await resolveModel(ctx);
    });
    // dispatch read the messages itself (30 ms), so that time is dispatch's, not `messages`.
    assert.deepEqual(lines, [
      'model_select {"ms":55,"import":5,"dispatch":50,"messages":0,"wrap":0,"model":"dispatch","session":"pin-session-d","turn":"pin-turn-d"}',
    ]);
    assert.deepEqual(Object.keys(result), ["model", "modelContextWindowTokens"]);
    assert.equal((result.model as { modelId?: string }).modelId, "dispatch");
    assert.equal(result.modelContextWindowTokens, 1_000_000);
  });
});

test("model_select, whole line: an opt-out stops before wrap", async () => {
  await withClock(async () => {
    const { ctx } = timedCtx({
      sessionId: "pin-session-e",
      turnId: "pin-turn-e",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool-call", toolName: "ultrafast", input: { on: false } }] },
      ],
    });
    let result: Record<string, unknown> = {};
    const lines = await captureLogs(async () => {
      result = await resolveModel(ctx);
    });
    assert.deepEqual(lines, [
      'model_select {"ms":35,"import":5,"dispatch":0,"messages":30,"wrap":0,"model":"deepseek","session":"pin-session-e","turn":"pin-turn-e"}',
    ]);
    assert.deepEqual(result, { model: DEEPSEEK, reasoning: "none" });
  });
});

test("model_select, whole line: the off-until gate adds `ultrafast` and `offUntil` between model and session", async () => {
  const previousEnv = process.env.B_ULTRAFAST_OFF_UNTIL;
  process.env.B_ULTRAFAST_OFF_UNTIL = String(T0 + 60_000);
  try {
    await withClock(async () => {
      beginTurn("pin-session-f", "pin-turn-f");
      const { ctx } = timedCtx({ sessionId: "pin-session-f", turnId: "pin-turn-f" });
      const lines = await captureLogs(() => resolveModel(ctx));
      assert.deepEqual(lines, [
        `model_select {"at":5,"ms":35,"import":5,"dispatch":0,"messages":30,"wrap":0,"model":"deepseek","ultrafast":"off-until","offUntil":${T0 + 60_000},"session":"pin-session-f","turn":"pin-turn-f"}`,
      ]);
      endTurn("pin-session-f", "pin-turn-f");
    });
  } finally {
    if (previousEnv === undefined) delete process.env.B_ULTRAFAST_OFF_UNTIL;
    else process.env.B_ULTRAFAST_OFF_UNTIL = previousEnv;
  }
});

test("model_select logs once per `${sessionId}:${turnId}`, even when both are undefined", async () => {
  await withClock(() =>
    withProvider(primaryStreams, async () => {
      const lines = await captureLogs(async () => {
        // Two different contexts, neither with a session id or a turn: one key, one line.
        await resolveModel(timedCtx({}).ctx);
        await resolveModel(timedCtx({}).ctx);
      });
      // JSON drops the undefined session and turn, so the line ends at `model`.
      assert.deepEqual(lines, ['model_select {"ms":49,"import":5,"dispatch":0,"messages":30,"wrap":14,"model":"fireworks"}']);
    }),
  );
});

test("the logged-turn memory clears wholesale once it holds more than 200 turns", async () => {
  // Workers return before any warm-up or message read, so each call here only logs.
  const resolveTurn = async (turnId: string) =>
    selectLines(await captureLogs(() => resolveModel(fakeCtx({ sessionId: "pin-session-cap", turnId, via: "worker" })))).length;
  let fresh = 0;
  const newTurn = () => resolveTurn(`pin-cap-${(fresh += 1)}`);

  // Earlier tests left an unknown number of turns behind. Add turns until the probe logs again:
  // that is the clear, and it leaves exactly the turn that triggered it plus the probe.
  assert.equal(await resolveTurn("pin-cap-probe"), 1);
  let cleared = false;
  for (let i = 0; i < 250 && !cleared; i += 1) {
    assert.equal(await newTurn(), 1);
    cleared = (await resolveTurn("pin-cap-probe")) === 1;
  }
  assert.ok(cleared, "the memory never cleared");

  // 2 remembered. 199 more makes 201: over the cap, but nothing clears until the next new turn.
  for (let i = 0; i < 199; i += 1) assert.equal(await newTurn(), 1);
  assert.equal(await resolveTurn("pin-cap-probe"), 0);
  // The 202nd new turn clears everything first, so the probe is new again.
  assert.equal(await newTurn(), 1);
  assert.equal(await resolveTurn("pin-cap-probe"), 1);
});

test("model_fallback names the root session and model_ttft the session itself; an error fallback demotes the root", async () => {
  await withClock(() =>
    withProvider(primaryErrors, async () => {
      const resolveTurn = (turnId: string, messages?: unknown[]) =>
        resolveModel(timedCtx({ sessionId: "pin-child-g", rootSessionId: "pin-root-g", turnId, messages }).ctx);
      let first: Record<string, unknown> = {};
      await captureLogs(async () => {
        first = await resolveTurn("pin-turn-g1");
      });
      assert.deepEqual(first.modelOptions, { providerOptions: { fireworks: { prompt_cache_key: "pin-root-g" } } });

      const lines = await captureLogs(async () => {
        await (first.model as FakeStreamModel).doStream({});
      });
      assert.deepEqual(lines, [
        `model_fallback {"reason":"error","stage":"stream","primary":"${FIREWORKS}","fallback":"${DEEPSEEK}","session":"pin-root-g","budgetMs":4000,"elapsedMs":11}`,
        `model_ttft {"model":"${DEEPSEEK}","ms":33,"fellBack":true,"session":"pin-child-g","turn":"pin-turn-g1"}`,
      ]);

      // The root is demoted, so the next turn starts on DeepSeek, with no off-until keys in its line.
      let demoted: Record<string, unknown> = {};
      const demotedLines = await captureLogs(async () => {
        demoted = await resolveTurn("pin-turn-g2");
      });
      assert.deepEqual(demoted, { model: DEEPSEEK, reasoning: "none" });
      assert.deepEqual(demotedLines, [
        'model_select {"ms":35,"import":5,"dispatch":0,"messages":30,"wrap":0,"model":"deepseek","session":"pin-child-g","turn":"pin-turn-g2"}',
      ]);

      // An `ultrafast(on: true)` in the current turn clears the demotion.
      const backOn = await resolveTurn("pin-turn-g3", [
        { role: "user", content: "faster" },
        { role: "assistant", content: [{ type: "tool-call", toolName: "ultrafast", input: { on: true } }] },
      ]);
      assert.equal((backOn.model as { modelId?: string }).modelId, FIREWORKS);
    }),
  );
});

test("a lone ttft trip logs model_fallback without demoting; a second one in the window demotes", async () => {
  await withClock(() =>
    withProvider(primaryStalls, async () => {
      const resolveTurn = (turnId: string) => resolveModel(timedCtx({ sessionId: "pin-session-h", turnId }).ctx);
      const trip = async (turnId: string) => {
        const result = await resolveTurn(turnId);
        return captureLogs(async () => {
          await (result.model as FakeStreamModel).doStream({});
        });
      };
      assert.deepEqual(await trip("pin-turn-h1"), [
        `model_fallback {"reason":"ttft","stage":"stream","primary":"${FIREWORKS}","fallback":"${DEEPSEEK}","session":"pin-session-h","budgetMs":4000,"elapsedMs":5000}`,
        `model_ttft {"model":"${DEEPSEEK}","ms":5022,"fellBack":true,"session":"pin-session-h","turn":"pin-turn-h1"}`,
      ]);
      // Still ultrafast after one stall: this resolve returns the wrapped model, which trips again.
      assert.equal((await trip("pin-turn-h2")).length, 2);
      assert.deepEqual(await resolveTurn("pin-turn-h3"), { model: DEEPSEEK, reasoning: "none" });
    }),
  );
});

test("model_ttft from the primary; a scheduled run has no ttft budget, and generate calls log their stage", async () => {
  await withClock(async () => {
    await withProvider(primaryStreams, async () => {
      const result = await resolveModel(timedCtx({ sessionId: "pin-session-i", turnId: "pin-turn-i" }).ctx);
      const lines = await captureLogs(async () => {
        await (result.model as FakeStreamModel).doStream({});
      });
      assert.deepEqual(lines, [
        `model_ttft {"model":"${FIREWORKS}","ms":0,"fellBack":false,"session":"pin-session-i","turn":"pin-turn-i"}`,
      ]);
    });
    // A stall that would trip the watchdog on a chat turn is waited out on a scheduled run.
    await withProvider(
      async () => {
        tick(5000);
        return { stream: textStream() };
      },
      async () => {
        const scheduled = () => resolveModel(timedCtx({ sessionId: "pin-session-j", turnId: "pin-turn-j", auth: scheduleAuth }).ctx);
        const result = await scheduled();
        const lines = await captureLogs(async () => {
          await (result.model as FakeStreamModel).doStream({});
        });
        assert.deepEqual(lines, [
          `model_ttft {"model":"${FIREWORKS}","ms":5000,"fellBack":false,"session":"pin-session-j","turn":"pin-turn-j"}`,
        ]);
        const generateLines = await captureLogs(async () => {
          await (result.model as FakeStreamModel).doGenerate({});
        });
        assert.deepEqual(generateLines, [
          `model_fallback {"reason":"error","stage":"generate","primary":"${FIREWORKS}","fallback":"${DEEPSEEK}","session":"pin-session-j","budgetMs":null,"elapsedMs":11}`,
        ]);
      },
    );
  });
});

test("reasoning stays off until the turn calls `think` or reaches three tool calls", async () => {
  const call = (toolName: string) => ({ role: "assistant", content: [{ type: "tool-call", toolName, input: {} }] });
  const user = { role: "user", content: "hi" };
  const reasoningFor = async (name: string, messages: unknown[]) =>
    (await resolveModel(fakeCtx({ sessionId: "pin-session-k", turnId: `pin-turn-k-${name}`, messages }))).reasoning;
  await captureLogs(async () => {
    assert.equal(await reasoningFor("two", [user, call("search"), call("search")]), "none");
    assert.equal(await reasoningFor("three", [user, call("search"), call("search"), call("search")]), "provider-default");
    assert.equal(await reasoningFor("think", [user, call("think")]), "provider-default");
    // Only the current turn counts: earlier turns' calls do not turn reasoning on.
    assert.equal(await reasoningFor("earlier", [user, call("think"), call("search"), call("search"), user]), "none");
    // An opt-out picks DeepSeek, with the same reasoning rule.
    const optOut = { role: "assistant", content: [{ type: "tool-call", toolName: "ultrafast", input: { on: false } }] };
    assert.equal(await reasoningFor("deepseek", [user, optOut, call("think")]), "provider-default");
  });
});

test("the resolver labels a tracked turn's workload for the pre_model line", async () => {
  const workloadFor = async (name: string, options: Pick<TimedCtxOptions, "auth" | "schedule">) => {
    const sessionId = "pin-session-l";
    const turnId = `pin-turn-l-${name}`;
    beginTurn(sessionId, turnId);
    await resolveModel(timedCtx({ sessionId, turnId, ...options }).ctx);
    const workload = workloadOf(sessionId, turnId);
    endTurn(sessionId, turnId);
    return workload;
  };
  await captureLogs(async () => {
    // No `via`: the authenticator names the workload.
    assert.equal(await workloadFor("slack", { auth: guest }), "slack");
    assert.equal(await workloadFor("worker", { auth: ownerVia("worker") }), "worker");
    assert.equal(await workloadFor("report", { auth: ownerVia("worker-report") }), "worker-report");
    for (const via of ["whatsapp", "imessage", "sms", "voice", "routine", "events", "mcp"]) {
      assert.equal(await workloadFor(via, { auth: { ...guest, attributes: { role: "guest", via } } }), via);
    }
    assert.equal(await workloadFor("eval", { auth: { ...guest, attributes: { role: "guest", via: "eval" } } }), "other");
    assert.equal(await workloadFor("schedule", { auth: scheduleAuth, schedule: "dream" }), "schedule:dream");
    assert.equal(await workloadFor("schedule-unnamed", { auth: scheduleAuth }), "schedule:unknown");
  });
  // An untracked turn (no beginTurn) is left unlabelled.
  await captureLogs(() => resolveModel(timedCtx({ sessionId: "pin-session-l", turnId: "pin-turn-l-untracked" }).ctx));
  assert.equal(workloadOf("pin-session-l", "pin-turn-l-untracked"), undefined);
});
