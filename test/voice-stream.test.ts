import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

process.env.B_VOICE_TOKEN = "offline";
process.env.PBX_CALLS_URL = "https://pbx.invalid";
process.env.PBX_CALLS_TOKEN = "offline";
// Run the actual opening SQL in memory, not against a configured Postgres database.
const database = `
  import { DatabaseSync } from 'node:sqlite';
  const sql = new DatabaseSync(':memory:');
  export async function db(name, schema) {
    if (name === 'call-ends') sql.exec(schema.replace('now()', 'CURRENT_TIMESTAMP'));
    if (name === 'pages') return {query: async (_, [session]) => ({rows: [{call_tap: session === 'test' ? 'Harbor Inn' : null}]})};
    if (name === 'phone-openings') sql.exec(schema);
    return { query: async (query, values) => {
      if (query.includes('from b_transcript')) return { rows: [{role:'user', text:values[0]}] };
      const stmt = sql.prepare(query.replace(/\\$\\d+/g, '?'));
      return stmt.columns().length ? { rows: stmt.all(...values) } : { rowCount: stmt.run(...values).changes };
    }};
  }
`;
const audio = `
  export const SAMPLE_RATE = 8000;
  export const level = frame => frame[0];
  export const speak = async text => Buffer.from(text);
  export const transcribePcm = async pcm => 'test utterance ' + pcm.length;
`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./db.js") return { url: "data:text/javascript," + encodeURIComponent(database), shortCircuit: true };
    if (specifier.endsWith("/voice-audio.js")) return { url: "data:text/javascript," + encodeURIComponent(audio), shortCircuit: true };
    return next(specifier, context);
  },
});
const { default: voice } = await import("../agent/channels/voice-stream.ts");

function connect(query: string, id?: string, stream: (turn: number) => unknown[] = () => []) {
  const firstTurn = Promise.withResolvers<void>();
  const turns: { text: string; options: any }[] = [];
  const sent: (string | Buffer)[] = [];
  const from = () => ({
    send: async (text: string, options: any) => {
      turns.push({ text, options });
      firstTurn.resolve();
      return { sessionId: "test", stream: () => stream(turns.length) };
    },
  });
  const peer = { send: (frame: string | Buffer) => sent.push(frame) };
  const headers = id ? { "x-b-call-id": id } : {};
  const socket = (voice.routes[0] as any).handler(new Request(`https://example.org/?token=offline${query}`, { headers }), { from });
  socket.open(peer);
  return {
    firstTurn: firstTurn.promise,
    turns,
    sent,
    close: () => socket.close(),
    pcm: (length: number, value = 1) => socket.message(peer, { uint8Array: () => new Uint8Array(length).fill(value) }),
    end: () => socket.message(peer, { rawData: '{"type":"end"}' }),
  };
}

test("a live page selection speaks on the phone without another utterance or answering an approval", async () => {
  const reply = Promise.withResolvers<void>();
  const line = connect("", undefined, (turn) => {
    if (turn === 1) return [{ type: "call.requested", data: { capability: { name: "publish_page" } } }];
    reply.resolve();
    return [{ type: "content.delta", data: { kind: "text", partId: "pick", delta: "Two rooms available." } }];
  });
  line.pcm(6400);
  line.pcm(11200, 0);
  await reply.promise;
  await setImmediate();
  assert.equal(line.turns.length, 2);
  assert.equal(line.turns[0].options.auth.attributes.device, "phone");
  assert.match(line.turns[1].text, /Harbor Inn/);
  assert.equal(line.turns[1].options.answerText, undefined);
  assert.equal(String(line.sent.at(-1)), "Two rooms available.");
  line.close();
});

test("speaker completes once per end marker even across the audio cap", async () => {
  const speaker = connect("&device=speaker&rate=16000");
  speaker.pcm(639990);
  speaker.pcm(50);
  speaker.pcm(32000);
  await setImmediate();
  assert.deepEqual(speaker.sent, []);
  speaker.end();
  speaker.pcm(640000);
  speaker.end();
  await setImmediate();
  assert.deepEqual(
    speaker.turns.map((t) => t.options.answerText),
    ["test utterance 640000"],
  );
  assert.equal(speaker.sent.filter((frame) => JSON.parse(String(frame)).state === "end").length, 2);
});

test("phone greetings and history belong only to one verified, live outbound leg", async (t) => {
  const start = (await import("../agent/tools/start_call.ts")).default;
  const hangUp = (await import("../agent/tools/hang_up_call.ts")).default;
  const ctx = { session: { id: "", auth: { current: { attributes: { role: "owner" } } } } };
  const tool = (dynamic: any) => dynamic[Object.getOwnPropertySymbols(dynamic)[0]](ctx);
  const calls = new Map<string, any>();
  let next: any;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const call = init.method === "POST" ? next : calls.get(url.split("/").at(-1)!);
    return Response.json(init.method === "DELETE" ? { ...call, state: "canceled" } : call);
  });
  async function dial(name: string, uuid: string | undefined = crypto.randomUUID()) {
    ctx.session.id = `source ${name}`;
    next = { call_id: name, b_call_id: uuid, state: "queued", flow: "b-voice", target: { type: "sccp", device: "desk" } };
    const result = await (await tool(start)).execute({ to: "desk phone", flow: "b-voice", timeout_s: 30, message: name }, ctx);
    assert.match(result.greeting, uuid ? /Queued/ : /unavailable/);
    calls.set(name, { ...next, state: "answered" });
    return uuid.replaceAll("-", "");
  }
  async function pickup(id?: string) {
    const line = connect("", id);
    line.pcm(6400);
    line.pcm(11200, 0);
    await line.firstTurn;
    return [String(line.sent[0]), line.turns[0].options.history?.[0].text];
  }
  const generic = ["Hey.", undefined];
  await dial("legacy", "");
  const missed = await dial("missed");
  calls.get("missed").state = "no_answer";
  assert.deepEqual(await pickup(crypto.randomUUID()), generic);
  assert.deepEqual(await pickup(), generic);
  assert.deepEqual(await pickup(missed), generic);
  const remapped = await dial("remapped");
  calls.get("remapped").b_call_id = crypto.randomUUID();
  assert.deepEqual(await pickup(remapped), generic);
  const a = await dial("a");
  const b = await dial("b");
  const canceled = await dial("canceled");
  await (await tool(hangUp)).execute({ call_id: "canceled" }, ctx);
  assert.deepEqual(await pickup(canceled), generic);
  assert.deepEqual(await Promise.all([pickup(b), pickup(a)]), [
    ["b", "source b"],
    ["a", "source a"],
  ]);
  assert.deepEqual(await pickup(a), generic);
  const expired = await dial("expired");
  const later = Date.now() + 31_000;
  t.mock.method(Date, "now", () => later);
  assert.deepEqual(await pickup(expired), generic);
});
