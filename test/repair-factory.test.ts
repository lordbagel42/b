import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { classify } from "../agent/lib/repair-case.ts";
import { apply, canShip, digest, freeze, paths, rollout } from "../repair/pilot.ts";
import { monitor, work, type Context, type Evidence, type Phase } from "../repair/factory.ts";
import { ask } from "../repair/model.ts";

const base = "a".repeat(40),
  candidate = "b".repeat(40),
  rollback = "c".repeat(40);
const path = paths["note-trim"];
const patch = { path, replacement: "export const NOTE_LIMIT = 500;" };
const old = "export const NOTE_LIMIT = 501;";

test("intake stores a bounded fixture and hashed event, not raw report data, in the job", async () => {
  process.env.B_REPAIR_INTAKE = "on";
  process.env.VERCEL_GIT_COMMIT_SHA = base;
  process.env.B_OWNER_SLACK_ID = "U_OWNER";
  const { submitReport } = await import("../agent/lib/reports.ts");
  const { slackAuth, delegateAuth } = await import("../agent/lib/owner.ts");
  const events = new Map<string, any>();
  let last: any[] = [];
  (pg.Pool.prototype as any).query = async (sql: string, args: any[]) => {
    if (!args) return { rows: [] };
    assert.match(sql, /on conflict \(source_key\).*returning id,delivery/);
    last = args;
    if (!events.has(args[6])) events.set(args[6], { id: args[0], delivery: args[7] });
    return { rows: [events.get(args[6])] };
  };
  const report = {
    kind: "bug",
    title: "report note 2001 blamed on status",
    details: "private",
    auth: slackAuth("U_OWNER"),
    idempotencyKey: "secret-ts",
  };
  const first = await submitReport(report);
  assert.equal(first.delivered, "factory");
  assert.equal(last[6], digest("secret-ts"));
  assert.equal(last[8], base);
  assert.equal(JSON.parse(last[9]).name, "report-note");
  assert.doesNotMatch(JSON.stringify(last.slice(6)), /private|secret-ts|U_OWNER/);
  assert.equal(last[10], "queued");
  assert.deepEqual(await submitReport(report), first);
  for (const auth of [slackAuth("guest"), delegateAuth("events"), { ...slackAuth("other"), attributes: { role: "owner" } }]) {
    assert.equal((await submitReport({ ...report, auth, idempotencyKey: JSON.stringify(auth) })).delivered, "triage");
  }
  assert.equal((await submitReport({ ...report, kind: "feature", idempotencyKey: "feature" })).delivered, "triage");
  delete process.env.VERCEL_GIT_COMMIT_SHA;
  await submitReport({ ...report, idempotencyKey: "no-sha" });
  assert.equal(last[10], "needs-info");
  assert.equal(classify("headers no text stream"), null);
  assert.equal(classify("compound command lost one action"), null);
});

test("only a scoped, pinned key and bounded one-shot coder request; no retries on quota", async () => {
  const fake = "fixture-only";
  process.env.B_REPAIR_TOKEN_PASS_KEY = fake;
  delete process.env.B_REPAIR_TOKEN_PASS_SHA256;
  let count = 0;
  const request = async (_: any, init: any) => {
    count++;
    const body = JSON.parse(init.body);
    assert.equal(body.model, "moonshotai/kimi-k3.1-pro");
    assert.deepEqual(body.providerOptions.gateway.only, ["token-pass"]);
    assert.equal(body.max_tokens, 1024);
    return new Response(null, { status: 403 });
  };
  const call = () => ask("code", {}, { task: "code" }, request);
  await assert.rejects(call(), /unconfigured/);
  process.env.B_REPAIR_TOKEN_PASS_SHA256 = digest(fake);
  process.env.AI_GATEWAY_API_KEY = fake;
  await assert.rejects(call(), /unconfigured/);
  delete process.env.AI_GATEWAY_API_KEY;
  await assert.rejects(call(), /unavailable/);
  assert.equal(count, 1);
});

function fixture() {
  const phases: Phase[] = [],
    pushed: string[] = [],
    steps: string[] = [];
  const e: Evidence = { started: Date.now(), usage: [], rejected: 0 };
  let head = base;
  const ctx: Context = {
    enabled: () => true,
    save: async (phase) => {
      phases.push(phase);
    },
    image: "offline",
    observe: async () => ({ live: head, smoke: true }),
    ask: async (task) => {
      if (task === "code") assert.equal(e.frozen?.failure, "untrimmed");
      return task === "triage" ? { case: "note-trim" } : task === "code" ? patch : { safe: true };
    },
    host: {
      main: () => head,
      source: (id) => (id === candidate ? patch.replacement : old),
      inspect: () => ({ parent: base, changed: [path] }),
      candidate: (parent) => (parent === base ? candidate : rollback),
      isolated: (id, _name, step) => {
        steps.push(step);
        return id === base ? "untrimmed" : "green";
      },
      publish: (r) => {
        assert.equal(r.base, head);
        head = r.candidate;
        pushed.push(head);
      },
    },
  };
  return { ctx, e, phases, pushed, steps, run: () => work("note-trim", e, ctx) };
}

test("the historical note failure admits only the diagnostic patch, not a test deletion or arbitrary code", () => {
  const line =
    '      if (!parsed.success) return Response.json({ error: `status must be one of ${STATUSES.join(", ")}` }, { status: 400 });';
  const replacement = line.replace(
    "error: ",
    'error: parsed.error.issues[0]?.path[0] === "note" ? "note must be a string of at most 2000 characters" : ',
  );
  assert.ok(freeze("report-note", base, "status-instead-of-note"));
  assert.equal(apply("report-note", line, { path: paths["report-note"], replacement }), replacement);
  for (const proposal of [
    { ...patch, path: "test/x.test.ts" },
    { ...patch, delete: "test/x" },
    { ...patch, replacement: "process.exit()" },
  ]) {
    assert.equal(apply("note-trim", old, proposal), null);
  }
});

test("passing baseline or setup failure isn't a repro; bounded retries; gate binds SHA and all checks", async () => {
  for (const baseline of ["green", "unknown", "timeout"]) {
    const f = fixture();
    f.ctx.host.isolated = () => {
      if (baseline === "timeout") throw Error();
      return baseline;
    };
    await f.run();
    assert.equal(f.phases.at(-1), "needs-info");
    assert.deepEqual(
      f.e.usage.map((u) => u.task),
      ["triage"],
    );
    assert.deepEqual(f.pushed, []);
  }
  const bad = fixture();
  bad.ctx.host.inspect = () => ({ parent: base, changed: [path, "test/repair-factory.test.ts"] });
  await bad.run();
  assert.deepEqual(bad.pushed, []);
  const retry = fixture();
  retry.ctx.ask = async () => ({ case: "note-trim", delete: "test/x" });
  await retry.run();
  assert.equal(retry.e.rejected, 2);
  assert.deepEqual(retry.pushed, []);
  const f = fixture();
  await f.run();
  assert.deepEqual(f.steps, ["probe", "probe", "test", "typecheck", "build"]);
  assert.deepEqual(f.pushed, [candidate]);
  for (const change of [
    { main: rollback },
    { tested: rollback },
    { build: false },
    { probe: "red" },
    { enabled: false },
    { reviewed: false },
  ]) {
    assert.equal(canShip(f.e.release!, { ...f.e.check!, ...change }), false);
  }
  await monitor(f.e, f.ctx);
  assert.equal(f.phases.at(-1), "watch");
  f.e.healthySince = Date.now() - 121000;
  await monitor(f.e, f.ctx);
  assert.equal(f.phases.at(-1), "shipped");
});

test("independent monitor distinguishes not live, stale main and failed rollout; verifies exact recovery", async () => {
  const f = fixture();
  await f.run();
  const r = f.e.release!;
  assert.equal(rollout(r, candidate, base, true, true), "not-live");
  assert.equal(rollout(r, rollback, candidate, false, false), "halt");
  assert.equal(rollout(r, candidate, rollback, false, false), "halt");
  assert.equal(rollout(r, candidate, candidate, null, false), "halt");
  f.ctx.observe = async () => ({ live: candidate, smoke: false });
  await monitor(f.e, f.ctx);
  assert.deepEqual(f.pushed, [candidate, rollback]);
  assert.equal(f.phases.at(-1), "recovering");
  f.ctx.observe = async () => ({ live: rollback, smoke: true });
  await monitor(f.e, f.ctx);
  assert.equal(f.phases.at(-1), "recovered");
});
