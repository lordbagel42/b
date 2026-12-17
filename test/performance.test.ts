import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import provider from "../agent/instrumentation/performance.ts";
import { finishReply, markReply, type Sample } from "../agent/lib/models/performance.ts";

process.env.POSTGRES_URL = "postgres://fixture.invalid";
process.env.B_BOARD_INSPECTOR_KEY = "fixture";
process.env.B_OWNER_SLACK_ID = "U_OWNER";
const { default: channel } = await import("../agent/channels/inspect.ts");
const { default: tool } = await import("../agent/tools/model_timing.ts");

test("settlement records outcomes once per flush without content, reasoning or helper turns", async (t) => {
  const samples: Sample[] = [];
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, values: string[]) => {
    if (sql.startsWith("insert")) samples.push(...JSON.parse(values[0]));
  });
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const events = provider.events!;
  let value: unknown;
  const ctx = {
    state: {
      get: () => value,
      set: (v: unknown) => {
        value = v;
      },
    },
  } as never;
  const scope = { sessionId: "s", turnId: "t" };
  const failed = { idempotencyKey: "key", outcome: "failed", output: "private", scope } as never;
  events["turn.started"]!({ parentLineage: {} } as never, ctx);
  events["turn.settled"]!(failed, ctx);
  events["model.call.started"]!({} as never, ctx);
  now += 500;
  events["model.call.settled"]!(failed, ctx);
  events["call.requested"]!({ capability: { kind: "tool" }, toolName: "read", input: "private" } as never, ctx);
  now += 100;
  events["call.settled"]!(failed, ctx);
  assert.deepEqual(samples, []);
  await provider.flush!();
  await provider.flush!();
  assert.deepEqual(samples, [
    { kind: "model", key: "key", turnKey: '["s","t"]', outcome: "failed", ms: 500, at: 1500 },
    { kind: "tool", key: "key", turnKey: '["s","t"]', label: "read", outcome: "failed", ms: 100, at: 1600 },
  ]);
});

test("first successful Slack delivery includes the send, fallback wins over a failed stream", async (t) => {
  const samples: Sample[] = [];
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, values: string[]) => {
    if (sql.startsWith("insert")) samples.push(...JSON.parse(values[0]));
  });
  t.mock.method(Date, "now", () => 5000);
  const clock = { started: 1000 };
  markReply(clock, 2000, false);
  await finishReply(clock, "s", "failed");
  const restored = structuredClone(clock);
  markReply(restored, 4600, true);
  markReply(restored, 4800, true);
  await finishReply(restored, "s", "delivered");
  await finishReply({ started: 4000 }, "s", "silent");
  assert.deepEqual(
    samples.map((s) => [s.kind, s.outcome, s.ms]),
    [
      ["slack", "failed", null],
      ["slack", "completed", 4000],
      ["send", "completed", 400],
      ["slack", "unobserved", null],
    ],
  );
});

test("only the inspector cookie and owner tool can read the same summary; database errors aren't zeros", async (t) => {
  const route = (channel as any).routes.find((r: any) => r.method === "GET" && r.path.endsWith("/:p0"));
  const page = (cookie = "") => route.handler(new Request("https://example.test/eve/v1/inspect/performance", { headers: { cookie } }));
  const ctx = (principalId: string) => ({ session: { auth: { current: { authenticator: "slack", principalId } } } });
  const resolve = (tool as any)[Symbol.for("eve.dynamic")];
  const stats = { total: 5, timed: 3, other: 1, failed: 1, median: 1200, p95: 4200 };
  const query = t.mock.method(pg.Pool.prototype, "query", async (sql: string) => {
    if (sql.includes("satellite_trace")) return { rows: [stats] };
    return { rows: [{ kind: "slack", ...stats }] };
  });
  for (const cookie of ["", "b_inspect=wrong", "b_inspect=%zz"]) assert.equal((await page(cookie)).status, 404);
  assert.equal(await resolve(ctx("guest")), null);
  assert.equal(query.mock.callCount(), 0);
  const owner = ctx("U_OWNER");
  assert.deepEqual(await (await resolve(owner)).execute({}, owner), { slack: stats, satellite: stats });
  const response = await page("b_inspect=fixture");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.match(await response.text(), /4.2 s.*Satellite activity/s);
  query.mock.mockImplementation(async () => {
    throw new Error("private");
  });
  const unavailable = await page("b_inspect=fixture");
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private/);
});
