import assert from "node:assert/strict";
import { test } from "node:test";
import { guardSql, jsonSql, outsideLog, runReadOnly, type Connector } from "../agent/lib/memory/sql-guard.ts";

test("writes, DDL, and multiple statements are rejected", () => {
  for (const sql of [
    "insert into b_transcript values (1)",
    "update b_transcript set text = 'x'",
    "with t as (select 1) delete from b_transcript",
    "select 1; insert into b_transcript values (1)",
    "select 1; select 2",
    "select 1;;",
    "explain select 1",
    "set statement_timeout = '1s'",
    "",
    "-- only a comment",
  ]) {
    assert.equal(guardSql(sql).ok, false, sql);
  }
});

test("functions that reach past the query are rejected, however they're written", () => {
  for (const sql of [
    "select query_to_xml('select * from b_credential', true, true, '')",
    "select \"query_to_xml\"('select 1', true, true, '')",
    "select pg_catalog.pg_terminate_backend(pid) from b_transcript",
    "select pg_advisory_lock(4242)",
    "select pg_try_advisory_lock(hashtext('b_transcript'))",
    "select pg_sleep (10)",
    "select set_config('statement_timeout', '0', false)",
    "select * from dblink('host=x', 'select 1') as t(a int)",
    "select pg_read_file('/etc/passwd')",
  ]) {
    assert.equal(guardSql(sql).ok, false, sql);
  }
});

test("keywords inside string literals and comments don't count, and the literal runs unchanged", () => {
  for (const sql of [
    "select text from b_transcript where text ilike '%call%'",
    "select text from b_transcript where text ilike '%update the set%'",
    "select '--x' as dashes, $$drop table$$ as quoted",
    "-- drop table b_transcript\nselect 1",
    "/* delete */ select 1",
    "select 'pg_sleep(1)' as word",
  ]) {
    const result = guardSql(sql);
    assert.deepEqual(result, { ok: true, sql }, sql);
  }
  assert.deepEqual(guardSql("  select 1 ;  "), { ok: true, sql: "select 1" });
});

test("the plan check names every table and catalog function outside the log", () => {
  const plan = [
    {
      Plan: {
        "Node Type": "Aggregate",
        Plans: [
          { "Node Type": "Seq Scan", "Relation Name": "b_transcript" },
          { "Node Type": "Hash Join", Plans: [{ "Relation Name": "b_credential" }, { "Relation Name": "b_recall_use" }] },
          { "Node Type": "Function Scan", "Function Name": "pg_stat_get_activity" },
          { "Node Type": "Function Scan", "Function Name": "unnest" },
        ],
      },
    },
  ];
  assert.deepEqual(outsideLog(plan), ["b_credential", "pg_stat_get_activity()"]);
  assert.deepEqual(outsideLog([{ Plan: { "Relation Name": "b_transcript" } }]), []);
});

function fakePool(plan: unknown) {
  const calls: string[] = [];
  const released: (boolean | undefined)[] = [];
  const pool: Connector = {
    async connect() {
      return {
        async query(sql: string) {
          calls.push(sql);
          if (sql.startsWith("EXPLAIN")) return { rows: [{ "QUERY PLAN": plan }] };
          if (sql === jsonSql("select 1")) return { rows: [{ json: '[{"a":1}]' }] };
          return { rows: [] };
        },
        release(destroy?: boolean) {
          released.push(destroy);
        },
      };
    },
  };
  return { pool, calls, released };
}

test("a query over the log runs read-only, rolls back, and destroys its connection", async () => {
  const fake = fakePool([{ Plan: { "Relation Name": "b_transcript" } }]);
  assert.equal(await runReadOnly(fake.pool, "select 1", 7), '[{"a":1}]');
  assert.deepEqual(fake.calls, [
    "BEGIN TRANSACTION READ ONLY",
    "SET LOCAL statement_timeout = '5s'",
    `EXPLAIN (FORMAT JSON) ${jsonSql("select 1")}`,
    jsonSql("select 1"),
    "ROLLBACK",
  ]);
  assert.deepEqual(fake.released, [true]);
});

test("a query that plans onto another table never runs", async () => {
  const fake = fakePool([{ Plan: { "Relation Name": "b_credential" } }]);
  await assert.rejects(runReadOnly(fake.pool, "select 1", 7), /not b_credential/);
  assert.equal(fake.calls.includes(jsonSql("select 1")), false);
  assert.equal(fake.calls.at(-1), "ROLLBACK");
  assert.deepEqual(fake.released, [true]);
});
