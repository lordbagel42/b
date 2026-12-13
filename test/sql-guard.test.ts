import assert from "node:assert/strict";
import { test } from "node:test";
import { guardSql, wrappedSql } from "../agent/lib/sql-guard.ts";

test("writes and DDL are rejected", () => {
  const rejected = [
    "insert into b_transcript values (1)",
    "update b_transcript set text = 'x'",
    "delete from b_transcript",
    "drop table b_transcript",
    "alter table b_transcript add column x text",
    "create table t (id int)",
    "truncate b_transcript",
    "set statement_timeout = '1s'",
    "begin",
    "copy b_transcript to stdout",
  ];
  // a leading write verb also fails the single SELECT/WITH check, so exercise each keyword inside a select too.
  for (const sql of rejected) assert.equal(guardSql(sql).ok, false, sql);
  for (const sql of ["select 1; insert into b_transcript values (1)", "with t as (select 1) delete from b_transcript"]) {
    assert.equal(guardSql(sql).ok, false, sql);
  }
});

test("multi-statement input is rejected", () => {
  assert.equal(guardSql("select 1; delete from b_transcript").ok, false);
  assert.equal(guardSql("select 1;;").ok, false);
  assert.equal(guardSql("select 1; select 2").ok, false);
});

test("explain and empty sql are rejected", () => {
  assert.equal(guardSql("explain select 1").ok, false);
  assert.equal(guardSql("").ok, false);
  assert.equal(guardSql("   ").ok, false);
  assert.equal(guardSql("-- only a comment").ok, false);
});

test("a forbidden word inside a comment is allowed", () => {
  assert.equal(guardSql("-- drop table b_transcript\nselect 1").ok, true);
  assert.equal(guardSql("/* delete */ select 1").ok, true);
});

test("a keyword as a substring is allowed", () => {
  const result = guardSql("select 'deleted' as word");
  assert.deepEqual(result, { ok: true, sql: "select 'deleted' as word" });
});

test("a plain SELECT is allowed and wrapped with a limit parameter", () => {
  const result = guardSql("select id, text from b_transcript order by id desc");
  assert.deepEqual(result, { ok: true, sql: "select id, text from b_transcript order by id desc" });
  assert.equal(
    wrappedSql("select id, text from b_transcript order by id desc"),
    "SELECT * FROM (\nselect id, text from b_transcript order by id desc\n) AS t LIMIT $1",
  );
});

test("a trailing semicolon is allowed and stripped", () => {
  assert.deepEqual(guardSql("select 1;"), { ok: true, sql: "select 1" });
  assert.deepEqual(guardSql("  select 1 ;  "), { ok: true, sql: "select 1" });
});

test("the guard never throws on odd input and always reports ok", () => {
  for (const sql of [undefined, null, 42, {}, [], "x".repeat(100_000)]) {
    let result: ReturnType<typeof guardSql> | undefined;
    assert.doesNotThrow(() => {
      result = guardSql(sql as string);
    });
    assert.equal(typeof result?.ok, "boolean");
  }
});
