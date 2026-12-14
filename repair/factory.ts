import { z } from "zod";
import { ask } from "./model.js";
import * as release from "./release.js";
import { verify } from "./sandbox.js";

// Only existing product modules. Never select authority, credentials, CI, the factory or its harness.
const editable =
  /^agent\/lib\/(?:ability-card|card-spec|reply-text|report-update|routine-card|routine-time|satellite-card|satellite-name|step-labels|steps-card|worker-card|turn-clock|slack-links|context-budget|voice-audio|screen|satellite-live|steps-stream)\.ts$/;
const unsafe =
  /\b(?:process|globalThis|require|eval|Function|fetch|WebSocket|XMLHttpRequest|constructor|__proto__|prototype|Deno|Bun|child_process|node:fs|https?:|getToken|credentials|secrets?)\b|\bimport\s*\(|@ts-|\.skip\(|\.todo\(|\.only\(/i;
const short = z.string().trim().min(1).max(500);
const clarify = z.strictObject({ question: short });
const selection = z.union([clarify, z.strictObject({ paths: z.array(z.string()).min(1).max(6) })]);
const example = z.strictObject({ args: z.array(z.json()).max(8), expected: z.json() });
const plan = z.union([
  clarify,
  z.strictObject({
    plan: short,
    criteria: z.array(short).min(1).max(6),
    path: z.string(),
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
    regression: example,
    control: example,
  }),
]);
const changes = z.strictObject({
  edits: z
    .array(z.strictObject({ path: z.string(), before: z.string().min(1).max(4000), after: z.string().max(6000) }))
    .min(1)
    .max(10),
});
const review = z.strictObject({ safe: z.boolean(), reason: short });
type Plan = Exclude<z.infer<typeof plan>, { question: string }> & { test: string };

// The planner supplies data, never executable test code. Import a synchronous function from trusted main.
function probe(spec: Omit<Plan, "test">, files: Record<string, string>) {
  const { path, name, regression, control } = spec;
  if (!editable.test(path) || !files[path]?.includes(`export function ${name}(`)) throw Error("unknown probe");
  const data = JSON.stringify({ regression, control });
  if (data.length > 12000) throw Error("oversized fixture");
  return `import { test } from "node:test";
import assert from "node:assert/strict";
import { ${name} as subject } from "../${path}";
const { regression, control } = JSON.parse(${JSON.stringify(data)});
test("regression", () => assert.deepEqual(subject(...regression.args), regression.expected));
test("control", () => assert.deepEqual(subject(...control.args), control.expected));
`;
}
export type Job = {
  id: string;
  kind: string;
  title: string;
  details: string;
  session_id: string | null;
  phase: string;
  evidence: {
    directOwner?: boolean;
    started?: number;
    base?: string;
    paths?: string[];
    spec?: Plan;
    patch?: z.infer<typeof changes>;
    feedback?: string;
    candidate?: string;
    rollback?: string;
    since?: number;
    healthy?: number;
    observed?: number;
    failed?: number;
  };
};
export type Save = (phase: string, note: string) => Promise<void>;
const services = { ...release, ask, verify };

export function apply(files: Record<string, string>, patch: z.infer<typeof changes>) {
  const edits: Record<string, string> = {};
  for (const { path, before, after } of patch.edits) {
    if (
      !editable.test(path) ||
      !Object.hasOwn(files, path) ||
      unsafe.test(after) ||
      /\b(?:import|export\s+\*)\b/.test(after) ||
      before === after
    )
      throw Error("protected edit");
    const source = edits[path] ?? files[path];
    if (source.split(before).length !== 2) throw Error("ambiguous edit");
    edits[path] = source.replace(before, () => after);
  }
  return edits;
}

// One bounded stage per invocation. A durable watch is recorded before either ref update.
export async function advance(job: Job, save: Save, h = services) {
  const { phase, id, evidence: e } = job;
  const stop = (note: string) => save("needs-info", note);
  if (phase === "clarify") return stop("What should have happened instead? Describe the bug in your own words so I can test it.");
  if (phase === "watch" || phase === "recovering") {
    const target = e.rollback ?? e.candidate!;
    if (Date.now() - e.since! > 30 * 60000)
      return save("halt", `Could not confirm deployment of ${target}. Check production before retrying.`);
    if ((await h.head()) !== target) return save("halt", `Main differs from ${target}. Check the release before retrying.`);
    const state = await h.deployment(target);
    const health = state === "live" ? await h.health() : state === "pending" ? null : false;
    if (health === null) {
      if (!e.healthy && !e.failed) return;
      e.healthy = undefined;
      e.failed = 0;
      return save(phase, "Waiting for a confirmed production check.");
    }
    if (!e.observed || Date.now() - e.observed > 90000) {
      e.healthy = undefined;
      e.failed = 0;
    }
    e.observed = Date.now();
    if (health) {
      e.failed = 0;
      e.healthy ??= Date.now();
      if (Date.now() - e.healthy < 120000) return save(phase, "Production responded. Checking stability for two minutes.");
      return e.rollback
        ? stop(`Restored the previous version in ${target}. The change failed verification.`)
        : save("shipped", `Live and healthy: ${target}`);
    }
    e.healthy = undefined;
    e.failed = (e.failed ?? 0) + 1;
    if (e.failed < 2) return save(phase, "Deployment check failed. Confirming before rollback.");
    if (e.rollback) return save("halt", "Recovery failed. Check the serving revision and Vercel rollback before resuming.");
    e.rollback = await h.restore(e.base!, target);
    e.since = Date.now();
    e.failed = 0;
    await save("recovering", "Restoring the previous source tree.");
    return h.publish(target, e.rollback);
  }
  e.started ??= Date.now();
  const expired = () => Date.now() - e.started! >= 45 * 60000;
  if (expired()) return stop("The 45-minute work budget expired.");
  const publish = async () => {
    if (expired()) return stop("Work budget expired before publication.");
    e.since = Date.now();
    await save("watch", `Checks passed. Publishing ${e.candidate} and watching production.`);
    await h.publish(e.base!, e.candidate!);
  };
  if (phase === "approved") {
    if (!e.candidate || !e.base || (await h.head()) !== e.base) return stop("Main changed. Refile against the latest revision.");
    if ((await h.deployment(e.base)) !== "live" || (await h.health()) !== true) return stop("Main is not confirmed healthy in production.");
    return publish();
  }
  const request = { kind: job.kind, title: job.title.slice(0, 300), details: job.session_id ? job.details : "Owner-reported bug" };
  if (
    /Bearer\s+\S+|(?:password|secret|api[_-]?key|token)\s*[:=]|(?:ghp_|vck_|xoxb-|sk-)[\w-]{10,}|PRIVATE KEY/.test(JSON.stringify(request))
  )
    return stop("Please send a redacted reproduction.");
  if (phase === "queued") {
    e.base = await h.head();
    const paths = (await h.paths(e.base)).filter((p) => editable.test(p) || /^test\/[\w-]+\.test\.ts$/.test(p));
    const result = selection.parse(await h.ask("inspect", { request, paths }));
    if ("question" in result) return stop(result.question);
    if (!result.paths.every((p) => paths.includes(p)) || !result.paths.some((p) => editable.test(p)))
      return stop("This needs a module outside the factory’s editable files. No code changed.");
    e.paths = result.paths;
    return save("plan", "Reading the selected files and defining the acceptance test.");
  }
  const base = e.base!;
  if ((await h.head()) !== base) return stop("Main changed. Refile against the latest revision.");
  const files = Object.fromEntries(await Promise.all(e.paths!.map(async (p) => [p, await h.read(base, p)] as const)));
  const testPath = `test/factory-${id}.test.ts`;
  if (phase === "plan") {
    const spec = plan.parse(await h.ask("plan", { request, files, testPath }));
    if ("question" in spec) return stop(spec.question);
    e.spec = { ...spec, test: probe(spec, files) };
    return save("code", `Writing the change: ${spec.plan}`);
  }
  const spec = e.spec!;
  const input = { request, files, spec, editable: Object.keys(files).filter((p) => editable.test(p)) };
  if (phase === "code") {
    const previous = e.patch;
    e.patch = changes.parse(await h.ask("code", e.feedback ? { ...input, previous, feedback: e.feedback } : input));
    const revised = apply(files, e.patch);
    if (previous) {
      const prior = apply(files, previous);
      if (Object.keys(prior).length === Object.keys(revised).length && Object.keys(prior).every((path) => prior[path] === revised[path]))
        return stop("The revision did not address the review.");
    }
    return save("review", "Checking the patch and frozen test in a fresh review.");
  }
  const edits = apply(files, e.patch!);
  if (phase === "review") {
    const verdict = review.parse(await h.ask("review", { ...input, patch: e.patch }));
    if (!verdict.safe) {
      if (e.feedback) return stop(verdict.reason);
      e.feedback = verdict.reason;
      return save("code", "Revising the patch once against the same acceptance test.");
    }
    return save("verify", "Running the regression on both versions, typechecking, testing and building the patch.");
  }
  if (phase !== "verify") throw Error("unexpected phase");
  const automatic = await h.verify(await h.archive(base), edits, testPath, spec.test);
  if ((await h.deployment(base)) !== "live" || (await h.health()) !== true) return stop("Main is not confirmed healthy in production.");
  // Don't pin a mutable default in the permanent suite. Only the exact declaration may change.
  const budget = "agent/lib/context-budget.ts";
  const declaration = /^export const DEFAULT_CONTEXT_BUDGET_TOKENS = (\d{2,3}_?000);$/m;
  const match = edits[budget]?.match(declaration);
  const tokens = Number(match?.[1].replace("_", ""));
  const tuning =
    e.directOwner &&
    match &&
    tokens >= 64000 &&
    tokens <= 128000 &&
    Object.keys(edits).length === 1 &&
    spec.path === budget &&
    spec.name === "contextBudgetFromEnv" &&
    spec.regression.expected === tokens &&
    files[budget].replace(declaration, match[0]) === edits[budget];
  e.candidate = await h.prepare(base, tuning ? edits : { ...edits, [testPath]: spec.test }, id, job.kind);
  if (expired()) return stop("Work budget expired during verification. Refile against current main.");
  if (automatic !== true && !tuning)
    return save(
      "awaiting-approval",
      `Verified in Sandbox. Review https://github.com/lordbagel42/b/commit/${e.candidate} and DM me “release ${id}” to approve this patch before the 45-minute work budget expires.`,
    );
  return publish();
}
