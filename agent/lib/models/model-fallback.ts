import { gateway } from "ai";

import { demoteSession, noteTtftTrip } from "./model-selection.js";
import { DEEPSEEK_MODEL_ID, FIREWORKS_MODEL_ID } from "./models.js";

// A watchdog wrapper around a primary language model with a fallback: try the primary
// (Fireworks Nexus) first, but if it errors, or no model output arrives within the budget,
// run the same request on the fallback (DeepSeek) and stream its parts instead. If the primary
// has already delivered a part and then fails, the error propagates instead: a second
// model cannot continue a half-written reply.
//
// 4000 ms is deliberately above the normal case, not a tight timeout: measured Nexus
// time-to-first-token is ~1.2-1.9 s on a small prompt and ~3.2 s mean on real 52k-token
// prompts, so 4 s only trips on pathological spikes (one production call was measured at
// 31.7 s TTFT). When it does trip, production measured 5.9-10.5 s end to end once the
// fallback runs (measured 2026-12-11). Scheduled runs skip the TTFT budget entirely
// (ttftBudgetMs: null in ultrafastModel below): nobody is waiting on their first token there,
// and a trip would hand a long background run to the paid fallback for no benefit.
export const PRIMARY_MODEL_ID = FIREWORKS_MODEL_ID;
export const FALLBACK_MODEL_ID = DEEPSEEK_MODEL_ID;
export const TTFT_BUDGET_MS = 4000;

export type FallbackReason = "error" | "ttft";
export type FallbackStage = "stream" | "generate";

export interface FallbackInfo {
  reason: FallbackReason;
  stage: FallbackStage;
  primary: string;
  fallback: string;
  budgetMs: number | null;
  elapsedMs: number;
  error?: unknown;
}

// The installed `ai` package does not export a `LanguageModelV4` type name, and eve accepts
// any AI SDK language model (specification v2, v3, or v4) and invokes doGenerate/doStream
// itself with opaque options and results. So the wrapper — and the fakes in tests — use this
// structural duck type instead of a named AI SDK type.
export interface LanguageModelLike {
  readonly specificationVersion: "v2" | "v3" | "v4";
  readonly provider: string;
  readonly modelId: string;
  readonly supportedUrls: PromiseLike<Record<string, RegExp[]>> | Record<string, RegExp[]>;
  doGenerate(options: any): Promise<any>;
  doStream(options: any): Promise<{ stream: ReadableStream<any>; [key: string]: any }>;
}

export type LanguageModelFactory = (modelId: string) => LanguageModelLike;

export interface WithModelFallbackOptions {
  /** Budget in ms for the primary's first output (stream) or for it to resolve (generate). */
  budgetMs?: number;
  /**
   * TTFT watchdog budget in ms. A number overrides budgetMs. Null disables the TTFT race
   * entirely (no timer, no ttft fallback), while the error fallback still applies. Absent
   * means budgetMs, or TTFT_BUDGET_MS when that is absent too.
   */
  ttftBudgetMs?: number | null;
  /** Called exactly once per call that actually falls back, before the fallback attempt. */
  onFallback?: (info: FallbackInfo) => void;
  /**
   * Called once per streamed call when its first output arrives: the model that produced it
   * and the ms since the call started (the user-felt time to first token, fallback included).
   */
  onFirstOutput?: (info: { model: string; ms: number; fellBack: boolean }) => void;
  /** Clock, injectable for tests. Defaults to Date.now(). */
  now?: () => number;
}

export class TtftTimeoutError extends Error {
  constructor(modelId: string, budgetMs: number) {
    super(`${modelId} produced no output within ${budgetMs} ms`);
    this.name = "TtftTimeoutError";
  }
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const abortReason = (signal: AbortSignal): unknown => (signal as { reason?: unknown }).reason ?? new Error("Aborted");

const isCallerAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

// Forward a caller abort into a per-attempt controller, and return a function that stops
// forwarding. The primary attempt runs on the controller's signal so the watchdog can abort
// it on timeout without touching the caller's signal; once the primary wins, forwarding
// stays linked for the life of its stream so a later caller abort still reaches it.
function linkAbort(callerSignal: AbortSignal | undefined, target: AbortController): () => void {
  if (!callerSignal) return () => {};
  if (callerSignal.aborted) {
    target.abort(abortReason(callerSignal));
    return () => {};
  }
  const onAbort = () => {
    try {
      target.abort(abortReason(callerSignal));
    } catch {
      // Already aborted; nothing to forward.
    }
  };
  callerSignal.addEventListener("abort", onAbort, { once: true });
  let unlinked = false;
  return () => {
    if (unlinked) return;
    unlinked = true;
    callerSignal.removeEventListener("abort", onAbort);
  };
}

// Race a promise against the remaining budget and against the caller's abortSignal. On
// timeout, onTimeout runs first (abort the primary attempt), then the race rejects with a
// TtftTimeoutError naming the whole budget.
async function withBudget<T>(
  promise: PromiseLike<T>,
  remainingMs: number,
  fullBudgetMs: number,
  primaryModelId: string,
  callerSignal: AbortSignal | undefined,
  onTimeout: () => void,
): Promise<T> {
  if (remainingMs <= 0) {
    void Promise.resolve(promise).catch(() => {});
    onTimeout();
    throw new TtftTimeoutError(primaryModelId, fullBudgetMs);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new TtftTimeoutError(primaryModelId, fullBudgetMs));
    }, remainingMs);
  });
  const aborted = callerSignal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(abortReason(callerSignal));
        if (callerSignal.aborted) onAbort();
        else callerSignal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  try {
    return await (aborted ? Promise.race([promise, timeout, aborted]) : Promise.race([promise, timeout]));
  } finally {
    if (timer) clearTimeout(timer);
    if (callerSignal && onAbort) callerSignal.removeEventListener("abort", onAbort);
  }
}

// Race a promise against the caller's abortSignal only, with no timer. Used when the TTFT
// watchdog is disabled: the primary is awaited directly, but an abort still rejects promptly
// even if the primary ignores its signal.
async function withCallerAbort<T>(promise: PromiseLike<T>, callerSignal: AbortSignal | undefined): Promise<T> {
  if (!callerSignal) return await promise;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(callerSignal));
    if (callerSignal.aborted) onAbort();
    else callerSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) callerSignal.removeEventListener("abort", onAbort);
  }
}

function bothFailedError(primary: LanguageModelLike, primaryError: unknown, fallback: LanguageModelLike, fallbackError: unknown): Error {
  const error = new Error(
    `primary model ${primary.modelId} failed (${describeError(primaryError)}); ` +
      `fallback model ${fallback.modelId} also failed (${describeError(fallbackError)})`,
  );
  (error as { cause?: unknown }).cause = fallbackError;
  return error;
}

function notifyFallback(onFallback: WithModelFallbackOptions["onFallback"], info: FallbackInfo): void {
  // Logging/demotion must never break the fallback attempt it reports on.
  try {
    onFallback?.(info);
  } catch {
    // Best-effort notification only.
  }
}

// Keep protocol headers private until the model produces output. A tool call commits the
// stream just like text does: retrying after that could repeat an action.
async function readPrefix(reader: ReadableStreamDefaultReader<any>) {
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error("Model stream closed before producing output");
    if (value.type === "error") throw value.error ?? new Error("Model stream failed");
    if (value.type === "finish" && (value.finishReason?.unified ?? value.finishReason) !== "content-filter") {
      throw new Error("Model finished before producing output");
    }
    parts.push(value);
    if (["stream-start", "response-metadata", "text-start", "text-end", "reasoning-start", "reasoning-end", "raw"].includes(value.type))
      continue;
    if ((value.type === "text-delta" || value.type === "reasoning-delta") && value.delta === "") continue;
    return parts;
  }
}

// Replay the buffered prefix before pulling more from the provider. onDone
// unlinks a caller abort that was forwarded into the primary attempt; it runs when the
// stream finishes, errors, or is cancelled. An error after parts were delivered propagates
// to the reader as-is — no retry, by design.
function streamFromReader(reader: ReadableStreamDefaultReader<any>, prefix: unknown[], onDone: () => void): ReadableStream<any> {
  let finished = false;
  const release = () => {
    if (finished) return;
    finished = true;
    onDone();
    try {
      reader.releaseLock();
    } catch {
      // Lock already released or a read is still pending; the reader is done either way.
    }
  };
  return new ReadableStream<any>({
    start(controller) {
      for (const part of prefix) controller.enqueue(part);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      onDone();
      try {
        await reader.cancel(reason);
      } catch {
        // Already closed/errored.
      }
      release();
    },
  });
}

export function withModelFallback(
  primary: LanguageModelLike,
  fallback: LanguageModelLike,
  options: WithModelFallbackOptions = {},
): LanguageModelLike {
  const budgetMs: number | null = options.ttftBudgetMs === null ? null : (options.ttftBudgetMs ?? options.budgetMs ?? TTFT_BUDGET_MS);
  const now = options.now ?? Date.now;

  const wrapped: LanguageModelLike = {
    get specificationVersion() {
      return primary.specificationVersion;
    },
    get provider() {
      return primary.provider;
    },
    get modelId() {
      return primary.modelId;
    },
    get supportedUrls() {
      return primary.supportedUrls;
    },

    async doGenerate(callOptions: any): Promise<any> {
      const callerSignal: AbortSignal | undefined = callOptions?.abortSignal;
      const startedAt = now();
      const primaryController = new AbortController();
      const unlink = linkAbort(callerSignal, primaryController);
      const notify = (reason: FallbackReason, error: unknown) =>
        notifyFallback(options.onFallback, {
          reason,
          stage: "generate",
          primary: primary.modelId,
          fallback: fallback.modelId,
          budgetMs,
          elapsedMs: now() - startedAt,
          error,
        });

      let primaryError: unknown;
      try {
        const attempt = Promise.resolve(primary.doGenerate({ ...callOptions, abortSignal: primaryController.signal }));
        const result =
          budgetMs === null
            ? await withCallerAbort(attempt, callerSignal)
            : await withBudget(attempt, budgetMs - (now() - startedAt), budgetMs, primary.modelId, callerSignal, () =>
                primaryController.abort(),
              );
        unlink();
        return result;
      } catch (error) {
        primaryError = error;
      }
      unlink();
      // A caller abort is never a reason to fall back.
      if (isCallerAborted(callerSignal)) throw primaryError;
      notify(primaryError instanceof TtftTimeoutError ? "ttft" : "error", primaryError);
      try {
        return await fallback.doGenerate(callOptions);
      } catch (fallbackError) {
        if (isCallerAborted(callerSignal)) throw fallbackError;
        throw bothFailedError(primary, primaryError, fallback, fallbackError);
      }
    },

    async doStream(callOptions: any): Promise<{ stream: ReadableStream<any>; [key: string]: any }> {
      const callerSignal: AbortSignal | undefined = callOptions?.abortSignal;
      const startedAt = now();
      const primaryController = new AbortController();
      const unlink = linkAbort(callerSignal, primaryController);
      const notify = (reason: FallbackReason, error: unknown) =>
        notifyFallback(options.onFallback, {
          reason,
          stage: "stream",
          primary: primary.modelId,
          fallback: fallback.modelId,
          budgetMs,
          elapsedMs: now() - startedAt,
          error,
        });
      const remaining = () => (budgetMs === null ? Number.POSITIVE_INFINITY : budgetMs - (now() - startedAt));
      const firstOutput = (model: string, fellBack: boolean) => {
        try {
          options.onFirstOutput?.({ model, ms: now() - startedAt, fellBack });
        } catch {
          // Best-effort notification only.
        }
      };

      let primaryReader: ReadableStreamDefaultReader<any> | undefined;
      try {
        const primaryAttempt = Promise.resolve(primary.doStream({ ...callOptions, abortSignal: primaryController.signal }));
        const primaryResult =
          budgetMs === null
            ? await withCallerAbort(primaryAttempt, callerSignal)
            : await withBudget(primaryAttempt, remaining(), budgetMs, primary.modelId, callerSignal, () => {
                primaryController.abort();
              });
        primaryReader = primaryResult.stream.getReader();
        const reader = primaryReader;
        const firstRead = readPrefix(reader);
        const first =
          budgetMs === null
            ? await withCallerAbort(firstRead, callerSignal)
            : await withBudget(firstRead, remaining(), budgetMs, primary.modelId, callerSignal, () => {
                // Abort only. Cancelling the reader here could settle the pending read (as
                // done) before the timeout rejection reaches the race; the catch below cancels
                // the reader once the timeout has actually won.
                primaryController.abort();
              });
        // Output arrived within budget: the primary owns this call now, including
        // any error it raises later. unlink runs when its stream ends (see streamFromReader).
        firstOutput(primary.modelId, false);
        return { ...primaryResult, stream: streamFromReader(reader, first, unlink) };
      } catch (error) {
        const primaryError = error;
        if (primaryReader) {
          // A stalled provider's cleanup must not block the fallback.
          void primaryReader.cancel(primaryError).catch(() => {});
          try {
            primaryReader.releaseLock();
          } catch {
            // Already released.
          }
        }
        unlink();
        // A caller abort is never a reason to fall back.
        if (isCallerAborted(callerSignal)) throw primaryError;

        notify(primaryError instanceof TtftTimeoutError ? "ttft" : "error", primaryError);
        let fallbackResult: { stream: ReadableStream<any>; [key: string]: any };
        try {
          fallbackResult = await fallback.doStream(callOptions);
        } catch (fallbackError) {
          if (isCallerAborted(callerSignal)) throw fallbackError;
          throw bothFailedError(primary, primaryError, fallback, fallbackError);
        }
        // Peek at the fallback's first part too, so a fallback that fails immediately
        // surfaces as one error mentioning both failures instead of a bare stream error.
        // Once a first part has been delivered, later fallback errors propagate as-is.
        const fallbackReader = fallbackResult.stream.getReader();
        let first: unknown[];
        try {
          first = await readPrefix(fallbackReader);
        } catch (fallbackError) {
          void fallbackReader.cancel(fallbackError).catch(() => {});
          try {
            fallbackReader.releaseLock();
          } catch {
            // Already released.
          }
          if (isCallerAborted(callerSignal)) throw fallbackError;
          throw bothFailedError(primary, primaryError, fallback, fallbackError);
        }
        firstOutput(fallback.modelId, true);
        return { ...fallbackResult, stream: streamFromReader(fallbackReader, first, () => {}) };
      }
    },
  };
  return wrapped;
}

// Build a model through the same default provider eve itself uses, so auth is identical to
// passing a plain model-id string: eve resolves string models with
// `(globalThis as any).AI_SDK_DEFAULT_PROVIDER ?? gateway`.
// Keep behind this tiny injectable factory so tests can pass fakes instead of the gateway.
export function defaultLanguageModel(modelId: string): LanguageModelLike {
  const provider = (globalThis as any).AI_SDK_DEFAULT_PROVIDER ?? gateway;
  return provider.languageModel(modelId) as LanguageModelLike;
}

export interface CreateUltrafastFallbackModelOptions extends WithModelFallbackOptions {
  createModel?: LanguageModelFactory;
  primaryId?: string;
  fallbackId?: string;
}

export function createUltrafastFallbackModel(options: CreateUltrafastFallbackModelOptions = {}): LanguageModelLike {
  const createModel = options.createModel ?? defaultLanguageModel;
  return withModelFallback(
    createModel(options.primaryId ?? PRIMARY_MODEL_ID),
    createModel(options.fallbackId ?? FALLBACK_MODEL_ID),
    options,
  );
}

// The ultrafast model for one step of a conversation: Fireworks behind the watchdog, with the
// fallback's consequences wired in. `rootId` keys the demotion (model-selection.ts).
export function ultrafastModel(step: {
  rootId: string | undefined;
  sessionId: string | undefined;
  turnId: string | undefined;
  scheduled: boolean;
}): LanguageModelLike {
  return createUltrafastFallbackModel({
    ttftBudgetMs: step.scheduled ? null : undefined,
    onFallback: ({ reason, stage, primary, fallback, budgetMs, elapsedMs }) => {
      // An `error` fallback demotes at once. A `ttft` fallback demotes only when it is the second
      // trip inside the demotion window (noteTtftTrip): a lone stall leaves the session on
      // ultrafast. One epoch-ms `now` for both calls keeps the expiry identical either way.
      const now = Date.now();
      if (reason === "error" || noteTtftTrip(step.rootId, now)) demoteSession(step.rootId, now);
      console.log(`model_fallback ${JSON.stringify({ reason, stage, primary, fallback, session: step.rootId, budgetMs, elapsedMs })}`);
    },
    // Time to first token per streamed call, for the latency dashboards in Axiom. `session` here
    // is the session's own id, where model_fallback logs the root's: the dashboards read both as
    // they are, so neither can change to match the other.
    onFirstOutput: ({ model, ms, fellBack }) =>
      console.log(`model_ttft ${JSON.stringify({ model, ms, fellBack, session: step.sessionId, turn: step.turnId })}`),
  });
}
