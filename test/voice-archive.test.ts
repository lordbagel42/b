import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { createVoiceArchive } from "../agent/lib/voice/voice-archive.ts";

process.env.POSTGRES_URL = "postgres://fixture.invalid";
process.env.B_BOARD_INSPECTOR_KEY = "fixture";
const { default: channel } = await import("../agent/channels/inspect.ts");
const base = "/eve/v1/inspect/voice";
const owner = "b_inspect=fixture";

function request(path: string, method = "GET", cookie = owner, origin = "https://example.test"): Promise<Response> {
  const url = new URL(path, "https://example.test");
  const route = channel.routes.find((r) => r.method === method && r.path.split("/").length === url.pathname.split("/").length)!;
  return route.handler(new Request(url, { method, headers: { cookie, origin } }), {} as never);
}

test("only the inspector owner can list, play or delete; invalid paths never reach storage", async (t) => {
  const query = t.mock.method(pg.Pool.prototype, "query", async () => ({ rows: [] }));
  const group = `${base}/${crypto.randomUUID()}`;
  for (const cookie of ["", "b_inspect=wrong", "b_inspect=%zz"]) {
    assert.equal((await request(base, "GET", cookie)).status, 404);
    assert.equal((await request(`${group}/1.wav`, "GET", cookie)).status, 404);
    assert.equal((await request(group, "DELETE", cookie)).status, 404);
  }
  assert.equal((await request(group, "DELETE", owner, "https://evil.test")).status, 404);
  assert.equal((await request(`${group}/..%2Fsecret.wav`)).status, 404);
  assert.equal((await request(`${base}/not-a-uuid`, "DELETE")).status, 404);
  assert.equal((await request(`${base}?before=9999999999999999999`)).status, 404);
  assert.equal((await request(base, "DELETE")).status, 405);
  assert.equal(query.mock.callCount(), 0);
});

test("ordered writes survive close, list without bytes, play as private WAV, and delete together", async (t) => {
  const inserts: unknown[][] = [];
  const saved = Promise.withResolvers<void>();
  let swept = false;
  t.mock.method(pg.Pool.prototype, "query", async (sql: string, values: unknown[]) => {
    if (sql.startsWith("create")) return;
    if (sql.startsWith("delete") && sql.includes("interval '30 days'")) {
      swept = true;
      return;
    }
    if (sql.startsWith("insert")) {
      inserts.push(values);
      if (inserts.length === 2) saved.resolve();
      return;
    }
    if (sql.startsWith("delete")) {
      assert.deepEqual(values, [inserts[0][0]]);
      inserts.length = 0;
      return;
    }
    assert.match(sql, /recorded_at >= now\(\) - interval '30 days'/);
    if (sql.startsWith("select pcm")) {
      return { rows: inserts.filter(([id, n]) => id === values[0] && n === values[1]).map((v) => ({ pcm: v[8], rate: v[4] })) };
    }
    assert.deepEqual(values, [inserts[0][0], null]);
    return {
      rows: inserts.map(([recording, position, recordedAt, device, rate, side, sessionId, transcript]) => ({
        recording,
        position,
        recordedAt,
        device,
        rate,
        side,
        sessionId,
        transcript,
      })),
    };
  });
  const archive = createVoiceArchive("speaker", 16000);
  const pcm = Buffer.from([1, 2, 3, 4]);
  archive.write("user", pcm, "hello");
  pcm.fill(0);
  archive.write("assistant", pcm, "hi", "session");
  archive.close();
  archive.write("user", pcm, "too late");
  assert.equal(inserts.length, 0);
  await saved.promise;
  assert.ok(swept);
  const id = inserts[0][0];
  assert.equal(inserts[1][0], id);
  const list = await request(`${base}?recording=${id}`);
  assert.equal(list.headers.get("cache-control"), "private, no-store");
  const { clips } = await list.json();
  assert.equal(clips.length, 2);
  assert.equal(clips[0].transcript, "hello");
  assert.ok(Date.parse(clips[0].recordedAt));
  assert.equal(clips[1].sessionId, "session");
  assert.equal(clips[1].position, 2);
  assert.equal(clips[0].audioUrl, `${base}/${id}/1.wav`);
  const audio = await request(clips[0].audioUrl);
  assert.equal(audio.headers.get("cache-control"), "private, no-store");
  assert.equal(audio.headers.get("content-type"), "audio/wav");
  const bytes = Buffer.from(await audio.arrayBuffer());
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.deepEqual([...bytes.subarray(44)], [1, 2, 3, 4]);
  assert.equal((await request(`${base}/${id}`, "DELETE")).status, 204);
  for (const clip of clips) assert.equal((await request(clip.audioUrl)).status, 404);
});
