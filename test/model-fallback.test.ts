// Runs b's model fallback watchdog against fake language models: no network. The primary
// either streams, errors, hangs, or yields-then-errors; the fallback records whether it
// was ever called, and onFallback records each fallback decision.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FALLBACK_MODEL_ID,
  PRIMARY_MODEL_ID,
  TTFT_BUDGET_MS,
  createUltrafastFallbackModel,
  withModelFallback,
  type FallbackInfo,
} from "../agent/lib/models/model-fallback.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const part = (text: string) => ({ type: "text-delta", text });

interface FakeOptions {
  streamParts?: unknown[];
  streamDelayMs?: number;
  streamHang?: boolean;
  streamError?: Error;
  streamRejects?: Error;
  generateResult?: unknown;
  generateRejects?: Error;
  generateHang?: boolean;
}

function fakeStream(opts: FakeOptions): ReadableStream<unknown> {
  const parts = opts.streamParts ?? [part("hi")];
  let index = 0;
  let cancelled = false;
  return new ReadableStream<unknown>({
    async pull(controller) {
      if (cancelled) return;
      if (opts.streamHang) return new Promise(() => {});
      if (opts.streamDelayMs) await sleep(opts.streamDelayMs);
      if (cancelled) return;
      if (index < parts.length) {
        controller.enqueue(parts[index++]);
        return;
      }
      if (opts.streamError) throw opts.streamError;
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
}

function fakeModel(modelId: string, opts: FakeOptions = {}) {
  const calls = { stream: [] as unknown[], generate: [] as unknown[] };
  return {
    specificationVersion: "v4" as const,
    provider: "fake-gateway",
    modelId,
    supportedUrls: { "text/*": [/^https:/] },
    calls,
    async doStream(options: unknown) {
      calls.stream.push(options);
      if (opts.streamRejects) throw opts.streamRejects;
      return { stream: fakeStream(opts) };
    },
    async doGenerate(options: unknown) {
      calls.generate.push(options);
      if (opts.generateRejects) throw opts.generateRejects;
      if (opts.generateHang) return new Promise(() => {});
      return (
        opts.generateResult ?? {
          content: [{ type: "text", text: "generated" }],
          finishReason: "stop",
          usage: {},
          warnings: [],
        }
      );
    },
  };
}

const wrapped = (primary: ReturnType<typeof fakeModel>, fallback: ReturnType<typeof fakeModel>, infos: FallbackInfo[], budgetMs = 1000) =>
  withModelFallback(primary as never, fallback as never, { budgetMs, onFallback: (info) => infos.push(info) });

async function collectInto(stream: ReadableStream<unknown>, into: unknown[]): Promise<unknown[]> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      into.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  return into;
}

const collect = async (stream: ReadableStream<unknown>) => collectInto(stream, []);

test("provider metadata doesn't win the first-token race", async () => {
  const primary = fakeModel(PRIMARY_MODEL_ID, {});
  primary.doStream = async () => ({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start" });
        controller.enqueue({ type: "text-start", id: "1" });
      },
    }),
  });
  const fallback = fakeModel(FALLBACK_MODEL_ID, {});
  const model = withModelFallback(primary, fallback, { ttftBudgetMs: 30 });
  assert.deepEqual(await collect((await model.doStream({})).stream), [part("hi")]);
  assert.equal(fallback.calls.stream.length, 1);
});

test("an empty stream or an error part before output falls back without leaking the prefix", async () => {
  for (const streamParts of [
    [],
    [{ type: "response-metadata" }, { type: "error", error: new Error("offline") }],
    [{ type: "text-start" }, { type: "text-delta", delta: "" }, { type: "text-end" }, { type: "finish", finishReason: "stop" }],
    [{ type: "finish", finishReason: { unified: "error" } }],
  ]) {
    const primary = fakeModel(PRIMARY_MODEL_ID, { streamParts });
    const fallback = fakeModel(FALLBACK_MODEL_ID, {});
    const model = withModelFallback(primary, fallback);
    assert.deepEqual(await collect((await model.doStream({})).stream), [part("hi")]);
  }
});

test("a tool-only stream keeps its headers and never retries the tool", async () => {
  const streamParts = [{ type: "stream-start" }, { type: "response-metadata" }, { type: "tool-call", toolName: "lights" }];
  const fallback = fakeModel(FALLBACK_MODEL_ID, {});
  const model = withModelFallback(fakeModel(PRIMARY_MODEL_ID, { streamParts }), fallback);
  assert.deepEqual(await collect((await model.doStream({})).stream), streamParts);
  assert.equal(fallback.calls.stream.length, 0);
});

test("primary streams normally: every part passes through in order and fallback is never called", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamParts: [part("a"), part("b"), part("c")] });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos);
  // Identity delegates to the primary.
  assert.equal(model.specificationVersion, "v4");
  assert.equal(model.provider, primary.provider);
  assert.equal(model.modelId, PRIMARY_MODEL_ID);
  assert.equal(model.supportedUrls, primary.supportedUrls);

  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("a"), part("b"), part("c")]);
  assert.equal(fallback.calls.stream.length, 0);
  assert.deepEqual(infos, []);
});

test("primary yields within budget: primary is used", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamParts: [part("slow-ish")], streamDelayMs: 10 });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos, 1000);
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("slow-ish")]);
  assert.equal(fallback.calls.stream.length, 0);
  assert.deepEqual(infos, []);
});

test("primary rejects before any part: fallback is used and onFallback fires once with reason error", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("primary boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("from fallback")] });
  const model = wrapped(primary, fallback, infos);
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("from fallback")]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "error");
  assert.equal(infos[0]!.stage, "stream");
  assert.equal(infos[0]!.primary, PRIMARY_MODEL_ID);
  assert.equal(infos[0]!.fallback, FALLBACK_MODEL_ID);
  assert.equal(infos[0]!.budgetMs, 1000);
  assert.equal(typeof infos[0]!.elapsedMs, "number");
});

test("onFirstOutput reports the model that produced the first real output and the time from call start", async () => {
  let clock = 1000;
  const firsts: { model: string; ms: number; fellBack: boolean }[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamParts: [{ type: "response-metadata" }, part("hi")] });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("rescued")] });
  const onFirstOutput = (info: (typeof firsts)[number]) => firsts.push(info);
  const model = withModelFallback(primary, fallback, { now: () => (clock += 250), onFirstOutput });
  await collect((await model.doStream({ prompt: [] })).stream);
  const broken = withModelFallback(fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("boom") }), fallback, {
    now: () => (clock += 250),
    onFirstOutput,
  });
  await collect((await broken.doStream({ prompt: [] })).stream);
  assert.deepEqual(
    firsts.map(({ model, fellBack }) => ({ model, fellBack })),
    [
      { model: PRIMARY_MODEL_ID, fellBack: false },
      { model: FALLBACK_MODEL_ID, fellBack: true },
    ],
  );
  assert.ok(firsts.every(({ ms }) => ms > 0));
});

test("primary yields nothing within a tiny budget: falls back with reason ttft", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("rescued")] });
  const model = wrapped(primary, fallback, infos, 30);
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("rescued")]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "ttft");
  assert.equal(infos[0]!.stage, "stream");
  assert.equal(infos[0]!.budgetMs, 30);
  assert.ok(infos[0]!.elapsedMs >= 10);
});

test("primary yields a part then errors: the error propagates and fallback is not used", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, {
    streamParts: [part("first")],
    streamError: new Error("mid-stream boom"),
  });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos);
  const { stream } = await model.doStream({ prompt: [] });
  const seen: unknown[] = [];
  await assert.rejects(collectInto(stream, seen), /mid-stream boom/);
  assert.deepEqual(seen, [part("first")]);
  assert.equal(fallback.calls.stream.length, 0);
  assert.deepEqual(infos, []);
});

test("both fail on stream: the thrown error mentions both failures", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("primary boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamRejects: new Error("fallback boom") });
  const model = wrapped(primary, fallback, infos);
  await assert.rejects(model.doStream({ prompt: [] }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /vmc\/fireworks/);
    assert.match(message, /primary boom/);
    assert.match(message, /deepseek\/deepseek-v4\.1-flash/);
    assert.match(message, /fallback boom/);
    return true;
  });
});

test("aborting params.abortSignal during stream: no fallback, abort propagates", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos, 1000);
  const controller = new AbortController();
  const attempt = model.doStream({ prompt: [], abortSignal: controller.signal });
  void sleep(10).then(() => controller.abort());
  await assert.rejects(attempt, (error: unknown) => (error as { name?: string }).name === "AbortError");
  assert.equal(fallback.calls.stream.length, 0);
  assert.deepEqual(infos, []);
});

test("doGenerate: primary result passes through and fallback is never called", async () => {
  const infos: FallbackInfo[] = [];
  const sentinel = { content: [{ type: "text", text: "primary generated" }], finishReason: "stop", usage: {}, warnings: [] };
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateResult: sentinel });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos);
  assert.equal(await model.doGenerate({ prompt: [] }), sentinel);
  assert.equal(fallback.calls.generate.length, 0);
  assert.deepEqual(infos, []);
});

test("doGenerate: primary rejects -> fallback used, onFallback once with reason error", async () => {
  const infos: FallbackInfo[] = [];
  const sentinel = { content: [{ type: "text", text: "fallback generated" }], finishReason: "stop", usage: {}, warnings: [] };
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateRejects: new Error("generate boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { generateResult: sentinel });
  const model = wrapped(primary, fallback, infos);
  assert.equal(await model.doGenerate({ prompt: [] }), sentinel);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "error");
  assert.equal(infos[0]!.stage, "generate");
});

test("doGenerate: primary never resolves within a tiny budget -> ttft fallback", async () => {
  const infos: FallbackInfo[] = [];
  const sentinel = { content: [{ type: "text", text: "fallback generated" }], finishReason: "stop", usage: {}, warnings: [] };
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { generateResult: sentinel });
  const model = wrapped(primary, fallback, infos, 30);
  assert.equal(await model.doGenerate({ prompt: [] }), sentinel);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "ttft");
  assert.equal(infos[0]!.stage, "generate");
  assert.equal(infos[0]!.budgetMs, 30);
});

test("doGenerate: both fail -> the thrown error mentions both failures", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateRejects: new Error("primary generate boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { generateRejects: new Error("fallback generate boom") });
  const model = wrapped(primary, fallback, infos);
  await assert.rejects(model.doGenerate({ prompt: [] }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /primary generate boom/);
    assert.match(message, /fallback generate boom/);
    assert.match(message, /vmc\/fireworks/);
    assert.match(message, /deepseek\/deepseek-v4\.1-flash/);
    return true;
  });
});

test("doGenerate: aborting params.abortSignal -> no fallback", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = wrapped(primary, fallback, infos, 1000);
  const controller = new AbortController();
  const attempt = model.doGenerate({ prompt: [], abortSignal: controller.signal });
  void sleep(10).then(() => controller.abort());
  await assert.rejects(attempt, (error: unknown) => (error as { name?: string }).name === "AbortError");
  assert.equal(fallback.calls.generate.length, 0);
  assert.deepEqual(infos, []);
});

test("createUltrafastFallbackModel builds both models through the injectable factory, budget default 4000", async () => {
  const infos: FallbackInfo[] = [];
  const made: string[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("primary boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("via factory")] });
  assert.equal(TTFT_BUDGET_MS, 4000);
  const model = createUltrafastFallbackModel({
    onFallback: (info) => infos.push(info),
    createModel: (modelId) => {
      made.push(modelId);
      return (modelId === PRIMARY_MODEL_ID ? primary : fallback) as never;
    },
  });
  assert.deepEqual(made, [PRIMARY_MODEL_ID, FALLBACK_MODEL_ID]);
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("via factory")]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.budgetMs, 4000);
});

const flushImmediates = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function gatedModel(modelId: string, gate: Promise<void>, streamPart: () => ReadableStream<unknown>, generateResult: unknown) {
  return {
    specificationVersion: "v4" as const,
    provider: "fake-gateway",
    modelId,
    supportedUrls: { "text/*": [/^https:/] },
    calls: { stream: [] as unknown[], generate: [] as unknown[] },
    async doStream(options: unknown) {
      this.calls.stream.push(options);
      return { stream: streamPart() };
    },
    async doGenerate(options: unknown) {
      this.calls.generate.push(options);
      await gate;
      return generateResult;
    },
  };
}

test("ttftBudgetMs null doStream: a first part that arrives late still uses the primary, with no fallback and no watchdog timer", async () => {
  const infos: FallbackInfo[] = [];
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const primary = gatedModel(
    PRIMARY_MODEL_ID,
    gate,
    () => {
      let sent = false;
      return new ReadableStream<unknown>({
        async pull(controller) {
          await gate;
          if (sent) return;
          sent = true;
          controller.enqueue(part("late"));
          controller.close();
        },
      });
    },
    null,
  );
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });

  const realSetTimeout = globalThis.setTimeout;
  let watchdogTimers = 0;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === undefined || delay >= 1000) watchdogTimers++;
    return realSetTimeout(fn as (...args: never[]) => void, delay, ...args);
  }) as typeof setTimeout;
  let settled = false;
  try {
    const attempt = model.doStream({ prompt: [] });
    void attempt.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flushImmediates();
    assert.equal(settled, false);
    assert.equal(fallback.calls.stream.length, 0);
    assert.deepEqual(infos, []);
    release();
    const { stream } = await attempt;
    assert.deepEqual(await collect(stream), [part("late")]);
    assert.equal(fallback.calls.stream.length, 0);
    assert.deepEqual(infos, []);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(watchdogTimers, 0);
});

test("ttftBudgetMs null doGenerate: a result that arrives late still uses the primary, with no fallback and no onFallback", async () => {
  const infos: FallbackInfo[] = [];
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const sentinel = { content: [{ type: "text", text: "late generated" }], finishReason: "stop", usage: {}, warnings: [] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const primary = gatedModel(PRIMARY_MODEL_ID, gate, () => fakeStream({}), sentinel);
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  let settled = false;
  const attempt = model.doGenerate({ prompt: [] });
  void attempt.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await flushImmediates();
  assert.equal(settled, false);
  assert.equal(fallback.calls.generate.length, 0);
  assert.deepEqual(infos, []);
  release();
  assert.equal(await attempt, sentinel);
  assert.equal(fallback.calls.generate.length, 0);
  assert.deepEqual(infos, []);
});

test("ttftBudgetMs null doStream: a primary error still falls back and notifies with reason error", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("primary boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("from fallback")] });
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("from fallback")]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "error");
  assert.equal(infos[0]!.stage, "stream");
  assert.equal(infos[0]!.budgetMs, null);
});

test("ttftBudgetMs null doGenerate: a primary error still falls back and notifies with reason error", async () => {
  const infos: FallbackInfo[] = [];
  const sentinel = { content: [{ type: "text", text: "fallback generated" }], finishReason: "stop", usage: {}, warnings: [] };
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateRejects: new Error("generate boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { generateResult: sentinel });
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  assert.equal(await model.doGenerate({ prompt: [] }), sentinel);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "error");
  assert.equal(infos[0]!.stage, "generate");
  assert.equal(infos[0]!.budgetMs, null);
});

test("ttftBudgetMs null doStream: both fail still mentions both failures", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamRejects: new Error("primary boom") });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamRejects: new Error("fallback boom") });
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  await assert.rejects(model.doStream({ prompt: [] }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /primary boom/);
    assert.match(message, /fallback boom/);
    return true;
  });
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "error");
});

test("ttftBudgetMs null doStream: a caller abort throws the abort reason and does not fall back", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  const controller = new AbortController();
  const attempt = model.doStream({ prompt: [], abortSignal: controller.signal });
  void sleep(10).then(() => controller.abort());
  await assert.rejects(attempt, (error: unknown) => (error as { name?: string }).name === "AbortError");
  assert.equal(fallback.calls.stream.length, 0);
  assert.deepEqual(infos, []);
});

test("ttftBudgetMs null doGenerate: a caller abort throws the abort reason and does not fall back", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID);
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: null,
    onFallback: (info) => infos.push(info),
  });
  const controller = new AbortController();
  const attempt = model.doGenerate({ prompt: [], abortSignal: controller.signal });
  void sleep(10).then(() => controller.abort());
  await assert.rejects(attempt, (error: unknown) => (error as { name?: string }).name === "AbortError");
  assert.equal(fallback.calls.generate.length, 0);
  assert.deepEqual(infos, []);
});

test("ttftBudgetMs as a small number still trips at that budget", async () => {
  const infos: FallbackInfo[] = [];
  const primary = fakeModel(PRIMARY_MODEL_ID, { streamHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { streamParts: [part("rescued")] });
  const model = withModelFallback(primary as never, fallback as never, {
    ttftBudgetMs: 30,
    onFallback: (info) => infos.push(info),
  });
  const { stream } = await model.doStream({ prompt: [] });
  assert.deepEqual(await collect(stream), [part("rescued")]);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "ttft");
  assert.equal(infos[0]!.budgetMs, 30);
});

test("ttftBudgetMs absent still trips at the default 4000 budget, driven by the injectable clock", async () => {
  const infos: FallbackInfo[] = [];
  const sentinel = { content: [{ type: "text", text: "fallback generated" }], finishReason: "stop", usage: {}, warnings: [] };
  const primary = fakeModel(PRIMARY_MODEL_ID, { generateHang: true });
  const fallback = fakeModel(FALLBACK_MODEL_ID, { generateResult: sentinel });
  let nowCalls = 0;
  const now = () => (nowCalls++ === 0 ? 0 : 100000);
  const model = withModelFallback(primary as never, fallback as never, {
    now,
    onFallback: (info) => infos.push(info),
  });
  assert.equal(await model.doGenerate({ prompt: [] }), sentinel);
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.reason, "ttft");
  assert.equal(infos[0]!.stage, "generate");
  assert.equal(infos[0]!.budgetMs, TTFT_BUDGET_MS);
});
