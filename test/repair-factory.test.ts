import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { advance, apply, type Job } from "../repair/factory.js";
import { ask } from "../repair/model.js";
import { shape } from "../repair/policy.mjs";

test("owner requests, reactions and runtime bugs enter the factory; guests and delegates cannot ship", async () => {
  process.env.B_OWNER_SLACK_ID = "UOWNER";
  delete process.env.B_REPAIR_INTAKE;
  process.env.VERCEL_ENV = "production";
  const { slackAuth, delegateAuth } = await import("../agent/lib/owner.js");
  const { submitReport } = await import("../agent/lib/reports.js");
  let phase = "";
  pg.Pool.prototype.query = async (_sql, args) => {
    if (!args) return { rows: [] };
    phase = args[8];
    return { rows: [{ id: args[0], delivery: args[7] }] };
  };
  const submit = async (auth: unknown, kind = "bug", reactionFromOwner?: boolean) =>
    (await submitReport({ auth, kind, reactionFromOwner, title: "test", details: "fixture", idempotencyKey: "test" })).delivered;
  assert.equal(await submit(slackAuth("UOWNER"), "feature"), "factory");
  assert.equal(phase, "queued");
  assert.equal(await submit(slackAuth("UOWNER"), "bug", false), "factory");
  assert.equal(phase, "clarify");
  assert.equal(await submit({ authenticator: "app", principalId: "eve:app", principalType: "runtime" }), "factory");
  for (const auth of [
    slackAuth("guest"),
    delegateAuth("events"),
    delegateAuth("eval"),
    { ...slackAuth("guest"), attributes: { role: "owner" } },
  ])
    assert.equal(await submit(auth), "triage");
});

const path = "agent/lib/report-update.ts";
const source = "export const NOTE_LIMIT = 500; export function trimNote(text:string){return text.slice(0,NOTE_LIMIT)}";
const spec = {
  plan: "Increase the display limit",
  criteria: ["501 characters fit"],
  path,
  name: "trimNote",
  regression: { args: ["x".repeat(501)], expected: "x".repeat(501) },
  control: { args: ["ok"], expected: "ok" },
};
const patch = { edits: [{ path, before: "500", after: "501" }] };
function fixture() {
  const job: Job = {
    id: "r_1234567890",
    kind: "feature",
    title: "Show 501 characters",
    details: "Only trim longer notes",
    session_id: "s",
    phase: "queued",
    evidence: {},
  };
  let main = "base";
  const pushes: string[] = [];
  const answers = { inspect: { paths: [path] }, plan: spec, code: patch, review: { safe: true, reason: "matches" } };
  const h = {
    head: async () => main,
    paths: async () => [path],
    read: async () => source,
    ask: async (task: keyof typeof answers) => answers[task],
    archive: async () => Buffer.alloc(0),
    verify: async (_, edits, testPath, test) => {
      assert.equal(test, job.evidence.spec?.test);
      assert.match(test, /trimNote as subject/);
      assert.equal(edits[path], source.replace("500", "501"));
      assert.equal(testPath, "test/factory-r_1234567890.test.ts");
      return true;
    },
    prepare: async (_base, files) => {
      assert.equal(files["test/factory-r_1234567890.test.ts"], job.evidence.spec?.test);
      return "candidate";
    },
    publish: async (base, sha) => {
      assert.equal(base, main);
      assert.ok(["watch", "recovering"].includes(job.phase));
      pushes.push(sha);
      main = sha;
    },
    health: async () => true,
    deployment: async () => "live" as const,
    restore: async () => "rollback",
  };
  const step = () =>
    advance(
      job,
      async (phase) => {
        job.phase = phase;
      },
      h,
    );
  const until = async (phase: string) => {
    for (let i = 0; i < 6 && job.phase !== phase; i++) await step();
    assert.equal(job.phase, phase);
  };
  return { job, h, step, until, pushes, answers };
}
test("a verified feature only ships after sustained production health", async () => {
  const f = fixture();
  await f.until("watch");
  assert.deepEqual(f.pushes, ["candidate"]);
  await f.step();
  assert.equal(f.job.phase, "watch");
  f.job.evidence.healthy = Date.now() - 121000;
  await f.step();
  assert.equal(f.job.phase, "shipped");
});
test("failed checks, changed main, protected paths and review veto stop publication", async () => {
  const bad = fixture();
  bad.answers.review.safe = false;
  await bad.until("needs-info");
  assert.deepEqual(bad.pushes, []);
  const f = fixture();
  await f.until("verify");
  f.h.verify = async () => {
    throw Error("red");
  };
  await assert.rejects(f.step(), /red/);
  f.h.head = async () => "another";
  await f.step();
  assert.equal(f.job.phase, "needs-info");
  assert.deepEqual(f.pushes, []);
  for (const path of ["agent/lib/owner.ts", "repair/model.ts", "test/abilities.test.ts", "agent/lib/../lib/report-update.ts"])
    assert.throws(() => apply({ [path]: source }, { edits: [{ ...patch.edits[0], path }] }));
});
test("only bounded changes to an existing program qualify for automatic release", async () => {
  assert.equal(shape(source), shape(source.replace("500", "501")));
  assert.notEqual(shape(source), shape(source.replace("500", "run()")));
  assert.notEqual(shape(source), shape(source.replace("slice", "split")));
  const f = fixture();
  f.h.verify = async () => false;
  await f.until("awaiting-approval");
  assert.deepEqual(f.pushes, []);
  f.job.phase = "approved";
  await f.step();
  assert.deepEqual(f.pushes, ["candidate"]);
});
test("approved commits cannot ship after main moves, expiry or unhealthy production", async () => {
  for (const reason of ["moved", "expired", "unhealthy"]) {
    const f = fixture();
    f.h.verify = async () => false;
    await f.until("awaiting-approval");
    f.job.phase = "approved";
    if (reason === "moved") f.h.head = async () => "new";
    if (reason === "expired") f.job.evidence.started = Date.now() - 46 * 60000;
    if (reason === "unhealthy") f.h.health = async () => false;
    await f.step();
    assert.equal(f.job.phase, "needs-info");
    assert.deepEqual(f.pushes, []);
  }
});
test("one revision keeps the original test and needs a fresh passing review", async () => {
  for (const safe of [true, false]) {
    const f = fixture();
    f.answers.code = { edits: [{ path, before: "500", after: "502" }] };
    f.answers.review = { safe: false, reason: "wrong limit" };
    await f.until("review");
    const test = f.job.evidence.spec.test;
    await f.step();
    assert.equal(f.job.phase, "code");
    assert.equal(f.job.evidence.feedback, "wrong limit");
    f.answers.code = patch;
    f.answers.review = { safe, reason: "second review" };
    await f.until(safe ? "watch" : "needs-info");
    assert.equal(f.job.evidence.spec.test, test);
    assert.deepEqual(f.pushes, safe ? ["candidate"] : []);
  }
});
test("only direct owner default budget edits within bounds can ship without another tap", async () => {
  const budget = "agent/lib/context-budget.ts";
  for (const [tokens, directOwner, extra, automatic] of [
    [64000, true, "", true],
    [128000, true, "", true],
    [63000, true, "", false],
    [129000, true, "", false],
    [96000, false, "", false],
    [96000, true, "\nrun();", false],
  ]) {
    const f = fixture();
    await f.until("verify");
    Object.assign(f.job.evidence, {
      directOwner,
      paths: [budget],
      spec: { ...spec, path: budget, name: "contextBudgetFromEnv", regression: { args: [""], expected: tokens }, test: "probe" },
      patch: { edits: [{ path: budget, before: "100_000;", after: `${tokens};${extra}` }] },
    });
    f.h.read = async () => "export const DEFAULT_CONTEXT_BUDGET_TOKENS = 100_000;";
    f.h.verify = async () => false;
    f.h.prepare = async (_, files) => {
      if (automatic) assert.deepEqual(Object.keys(files), [budget]);
      return "candidate";
    };
    await f.step();
    assert.equal(f.job.phase, automatic ? "watch" : "awaiting-approval");
  }
});
test("an inconclusive or missing sample resets the stability window and a superseded release pauses the queue", async () => {
  const f = fixture();
  await f.until("watch");
  await f.step();
  f.job.evidence.healthy = Date.now() - 121000;
  f.job.evidence.observed = Date.now() - 95000;
  await f.step();
  assert.equal(f.job.phase, "watch");
  f.h.deployment = async () => "pending";
  await f.step();
  assert.equal(f.job.evidence.healthy, undefined);
  f.h.head = async () => "new";
  await f.step();
  assert.equal(f.job.phase, "halt");
  assert.deepEqual(f.pushes, ["candidate"]);
});
test("two failures restore once and recovery does not claim shipment", async () => {
  const f = fixture();
  await f.until("watch");
  f.h.health = async () => false;
  await f.step();
  assert.deepEqual(f.pushes, ["candidate"]);
  await f.step();
  assert.deepEqual(f.pushes, ["candidate", "rollback"]);
  f.h.health = async () => true;
  await f.step();
  f.job.evidence.healthy = Date.now() - 121000;
  await f.step();
  assert.equal(f.job.phase, "needs-info");
});
test("Token Pass refusal never retries against ordinary credits", async () => {
  process.env.B_REPAIR_TOKEN_PASS_KEY = "fixture";
  let calls = 0;
  await assert.rejects(
    ask("code", {}, async (_, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.providerOptions.gateway.only, ["token-pass"]);
      assert.equal(body.model, "moonshotai/kimi-k3.1-pro");
      return new Response(null, { status: 403 });
    }),
    /unavailable/,
  );
  assert.equal(calls, 1);
});
