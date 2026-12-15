import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { advance, type Job } from "../repair/factory.js";
import { ask } from "../repair/model.js";
import { CheckFailure } from "../repair/sandbox.js";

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

const BASE = "a".repeat(40);
const path = "agent/lib/report-update.ts";
const testPath = "test/report-update.test.ts";
const done = { status: "done", summary: "Raised the note limit; regression added", regressionTests: [testPath] };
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
  let main = BASE;
  const pushes: string[] = [];
  const prompts: { prompt: string; resume?: string }[] = [];
  const files: Record<string, string | null> = { [path]: "501", [testPath]: "test" };
  const run = { current: { state: "finished", exit: 0, session: "fx-session", status: done } as Record<string, unknown> };
  const answers = { review: { safe: true, release: true, reason: "matches" } as Record<string, unknown> };
  const h = {
    head: async () => main,
    paths: async () => [path],
    read: async () => "500",
    ask: async () => answers.review,
    archive: async () => Buffer.alloc(0),
    verify: async (_: Buffer, changes: Record<string, string | null>, tests: string[]) => {
      assert.deepEqual(changes, files);
      assert.deepEqual(tests, job.evidence.tests);
      return false;
    },
    prepare: async (_base: string, changes: Record<string, string | null>) => {
      assert.deepEqual(changes, files);
      return "candidate";
    },
    publish: async (base: string, sha: string) => {
      assert.equal(base, main);
      assert.ok(["watch", "recovering"].includes(job.phase));
      pushes.push(sha);
      main = sha;
    },
    health: async () => true,
    deployment: async () => "live" as const,
    restore: async () => "rollback",
    workspace: {
      REPO: "/work/b",
      created: 0,
      removed: 0,
      async create() {
        h.workspace.created++;
      },
      async launch(_id: string, base: string, prompt: string, resume?: string) {
        assert.equal(base, job.evidence.base);
        prompts.push({ prompt, resume });
      },
      async poll() {
        return run.current;
      },
      async changes() {
        return { files: { ...files }, digest: JSON.stringify(files) };
      },
      async remove() {
        h.workspace.removed++;
      },
    },
  };
  const step = () =>
    advance(
      job,
      async (phase) => {
        job.phase = phase;
      },
      h as never,
    );
  const until = async (phase: string) => {
    for (let i = 0; i < 16 && job.phase !== phase; i++) await step();
    assert.equal(job.phase, phase);
  };
  return { job, h, step, until, pushes, prompts, files, run, answers };
}

test("a direct owner request runs fx in its workspace and ships once reviewed, verified and healthy", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
  await f.until("watch");
  assert.equal(f.h.workspace.created, 1);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0].prompt, /Only trim longer notes/);
  assert.equal(f.prompts[0].resume, undefined);
  assert.deepEqual(f.pushes, ["candidate"]);
  await f.step();
  f.job.evidence.healthy = Date.now() - 121000;
  await f.step();
  assert.equal(f.job.phase, "shipped");
  assert.equal(f.h.workspace.removed, 1);
});

test("a running fx job yields to other work and keeps its workspace", async () => {
  const f = fixture();
  await f.until("code");
  f.run.current = { state: "running" };
  assert.equal(await f.step(), "wait");
  assert.equal(f.job.phase, "code");
});

test("rejections and failed checks go back to the same fx session until they pass", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
  let reviews = 0;
  f.h.ask = async () => (++reviews === 1 ? { safe: false, reason: "assertion is too weak" } : f.answers.review);
  let checks = 0;
  f.h.verify = async () => {
    if (++checks === 1) throw new CheckFailure("typecheck", "TS2322 on line 4");
    return false;
  };
  await f.until("watch");
  assert.deepEqual(
    f.prompts.map((p) => p.resume),
    [undefined, "fx-session", "fx-session"],
  );
  assert.match(f.prompts[1].prompt, /assertion is too weak/);
  assert.match(f.prompts[2].prompt, /typecheck:\nTS2322 on line 4/);
  assert.equal(reviews, 3);
  assert.deepEqual(f.pushes, ["candidate"]);
});

test("a direct owner request can change the factory, CI and dependencies and ship it", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
  Object.assign(f.files, { "repair/factory.ts": "changed", ".github/workflows/check.yml": "ci", "package.json": "{}", "old.ts": null });
  await f.until("watch");
  assert.deepEqual(f.pushes, ["candidate"]);
});

test("indirect reports and reviewer holds wait for owner approval", async () => {
  for (const variant of ["indirect", "hold"]) {
    const f = fixture();
    f.job.evidence.directOwner = variant !== "indirect";
    if (variant === "hold") f.answers.review = { safe: true, release: false, reason: "needs a product decision" };
    await f.until("awaiting-approval");
    assert.deepEqual(f.pushes, []);
    f.job.phase = "approved";
    await f.step();
    assert.deepEqual(f.pushes, ["candidate"]);
  }
});

test("an indirect report ships alone only when policy marks it automatic and a regression proves it", async () => {
  const f = fixture();
  f.h.verify = async () => true;
  await f.until("watch");
  assert.deepEqual(f.pushes, ["candidate"]);
});

test("fx's question pauses the job, and the owner's reply continues the same session", async () => {
  const f = fixture();
  f.run.current = { state: "finished", exit: 0, session: "fx-session", status: { status: "question", question: "Which limit?" } };
  await f.until("needs-info");
  f.job.phase = "reply";
  f.job.evidence.reply = "Use 501";
  f.run.current = { state: "finished", exit: 0, session: "fx-session", status: done };
  await f.step();
  assert.equal(f.job.phase, "code");
  assert.deepEqual(f.prompts.at(-1), {
    prompt: "The owner replied:\n\nUse 501\n\nContinue the job, then write the result again.",
    resume: "fx-session",
  });
});

test("an interrupted fx run resumes, and moved main sends fx to rebase before verification", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
  await f.until("code");
  f.run.current = { state: "interrupted" };
  await f.step();
  assert.equal(f.job.evidence.crashes, 1);
  f.run.current = { state: "finished", exit: 0, session: "fx-session", status: done };
  await f.until("verify");
  const moved = "b".repeat(40);
  f.h.head = async () => moved;
  await f.step();
  assert.equal(f.job.phase, "code");
  assert.equal(f.job.evidence.base, moved);
  assert.match(f.prompts.at(-1)!.prompt, /Rebase factory\/r_1234567890/);
  // A reply after main moves again also rebases, so review diffs against the new main.
  const again = "c".repeat(40);
  f.h.head = async () => again;
  f.job.phase = "reply";
  f.job.evidence.reply = "keep going";
  await f.step();
  assert.equal(f.job.evidence.base, again);
  assert.match(
    f.prompts.at(-1)!.prompt,
    new RegExp(`Rebase factory/r_1234567890 onto it first \\(git fetch origin main && git rebase ${again}\\)`),
  );
});

test("the reviewer reads a diff built from main and the exact shipped contents", async () => {
  const f = fixture();
  let seen = "";
  f.h.ask = async (_: string, input: { diff: string }) => {
    seen = input.diff;
    return f.answers.review;
  };
  await f.until("verify");
  assert.match(seen, /--- agent\/lib\/report-update\.ts \(modified\) from line 1\n-500\n\+501/);
  assert.match(seen, /--- test\/report-update\.test\.ts \(added\)/);
});

test("a resumed job forgets an earlier release, and runaway attempts stop for the owner", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
  await f.until("code");
  Object.assign(f.job.evidence, { candidate: "old", rollback: "rb", since: 1, healthy: 1, failed: 1 });
  f.job.phase = "reply";
  f.job.evidence.reply = "try again";
  await f.step();
  for (const key of ["candidate", "rollback", "since", "healthy", "failed"]) assert.equal(f.job.evidence[key as "since"], undefined, key);
  f.h.ask = async () => ({ safe: false, reason: "still wrong" });
  for (let i = 0; i < 40 && f.job.phase !== "needs-info"; i++) await f.step();
  assert.equal(f.job.phase, "needs-info");
  assert.equal(f.job.evidence.runs, 13);
  assert.deepEqual(f.pushes, []);
});

test("a credential fx adds goes back to fx instead of into a public commit", async () => {
  const f = fixture();
  f.files[path] = 'const auth = `Bearer ${token}`;\nconst k = "ghp_abcdefghijklmnopqrstuvwxyz0123";';
  await f.until("code");
  await f.step();
  assert.equal(f.job.phase, "code");
  assert.match(f.prompts.at(-1)!.prompt, /look[s]? like a credential/);
  f.files[path] = "const auth = `Bearer ${token}`;";
  await f.until("review");
});

test("a change made after fx reported is re-checked before review", async () => {
  const f = fixture();
  await f.until("review");
  f.files[path] = "502";
  await f.step();
  assert.equal(f.job.phase, "code");
  assert.match(f.prompts.at(-1)!.prompt, /changed after you reported/);
});

test("an inconclusive or missing sample resets the stability window and a superseded release pauses the queue", async () => {
  const f = fixture();
  f.job.evidence.directOwner = true;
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
  f.job.evidence.directOwner = true;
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
    ask("review", {}, async (_, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.providerOptions.gateway.only, ["token-pass"]);
      assert.equal(body.model, "deepseek/deepseek-v4.1-flash");
      return new Response(null, { status: 403 });
    }),
    /unavailable/,
  );
  assert.equal(calls, 1);
});
