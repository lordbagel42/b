import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

process.env.B_VOICE_TOKEN = "offline";
process.env.B_OWNER_SLACK_ID = "UOFFLINE";
process.env.PBX_CALLS_URL = "https://pbx.invalid";
process.env.PBX_CALLS_TOKEN = "offline";
// Run the actual opening SQL in memory, not against a configured Postgres database.
const database = `
  import { DatabaseSync } from 'node:sqlite';
  const sql = new DatabaseSync(':memory:');
  export async function db(name, schema) {
    if (name === 'ability-phrases') return {query: async (_, args) => ({rows: globalThis.voiceFixture.phrases.filter(row => args?.includes(row.phrase))})};
    if (name === 'abilities') return {query: async () => ({rows:[]})};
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
  export const level = frame => frame[0] === 2 ? 0.005 : frame[0];
  const fixture = globalThis.voiceFixture;
  export async function speak(text,rate,signal) {
    fixture.spoken.push([text,rate]);
    fixture.speakSignals.push(signal);
    if (fixture.hold) await fixture.hold(text.trim(),signal);
    if (fixture.more && text.trim()==='so hurry.') await fixture.more;
    return Buffer.from(text);
  }
  export const transcribePcm = async (pcm,rate,signal) => {
    fixture.inputs.push({bytes:pcm.length,signal});
    if (signal && fixture.failEarly) throw Error('offline');
    if (signal && fixture.check && pcm.length === 17600) return fixture.check;
    if (signal && fixture.partial) return fixture.partial;
    if (!signal && fixture.final) return fixture.final;
    return 'test utterance ' + pcm.length;
  };
`;
const fixture = {
  phrases: ["turn on lights", "yes"].map((phrase) => ({
    phrase,
    slug: "lights",
    args: { power: "on" },
    reply: "Lights on.",
    disabled_at: null as Date | null,
  })),
  inputs: [] as { bytes: number; signal?: AbortSignal }[],
  spoken: [] as [string, number][],
  speakSignals: [] as (AbortSignal | undefined)[],
  failEarly: false,
  predictions: 0,
  chat: async (_prompt: string) => "Thanks!",
  guess: undefined as string | undefined,
  recent: [] as { role: string; content: string }[],
  partial: "",
  check: "",
  final: "",
  hold: undefined as ((text: string, signal: AbortSignal) => Promise<void>) | undefined,
  more: undefined as Promise<void> | undefined,
  clips: [] as string[],
};
Object.assign(globalThis, { voiceFixture: fixture });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../db.js") return { url: "data:text/javascript," + encodeURIComponent(database), shortCircuit: true };
    if (specifier === "ai" && context.parentURL?.endsWith("/phone-chat.ts"))
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const generateText = async ({prompt}) => ({text: await globalThis.voiceFixture.chat(prompt), finishReason: 'stop'})`,
          ),
        shortCircuit: true,
      };
    if (specifier.endsWith("/voice-prediction.js"))
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "export async function predictSentence(q,recent){const f=globalThis.voiceFixture;f.predictions++;f.recent=recent.slice();return f.guess??'Paris.'}" +
              "export const soundsSame=(a,b)=>a.toLowerCase().replace(/[^a-z0-9 ]/g,'').trim()===b.toLowerCase().replace(/[^a-z0-9 ]/g,'').trim()",
          ),
        shortCircuit: true,
      };
    if (specifier.endsWith("/voice-audio.js")) return { url: "data:text/javascript," + encodeURIComponent(audio), shortCircuit: true };
    if (specifier.endsWith("/voice-archive.js"))
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const createVoiceArchive = device => ({write(side){globalThis.voiceFixture.clips.push(device+':'+side)},close(){}})`,
          ),
        shortCircuit: true,
      };
    return next(specifier, context);
  },
});
const { default: voice } = await import("../agent/channels/voice-stream.ts");
const { onlyText, turnText } = await import("../agent/lib/said.ts");
const { phraseOf } = await import("../agent/lib/abilities/abilities.ts");

function connect(
  query: string,
  id?: string,
  stream: (turn: number) => unknown[] | AsyncIterable<unknown> = () => [],
  warmup?: Promise<void>,
) {
  const firstTurn = Promise.withResolvers<void>();
  const turns: { text: string; options: any }[] = [];
  const sent: (string | Buffer)[] = [];
  const created: { key: string; options: any }[] = [];
  const retired: string[] = [];
  const pending: Promise<unknown>[] = [];
  const from = (key: string) => ({
    create: async (options: any) => {
      created.push({ key, options });
      await warmup;
      return { created: true, session: { end: () => retired.push(key) } };
    },
    send: async (text: string, options: any) => {
      turns.push({ text, options });
      firstTurn.resolve();
      return { sessionId: "test", stream: () => stream(turns.length) };
    },
  });
  const closes: number[] = [];
  const heard = Promise.withResolvers<void>();
  const peer = {
    send: (frame: string | Buffer) => {
      sent.push(frame);
      if (Buffer.isBuffer(frame)) heard.resolve();
    },
    close: (code: number) => closes.push(code),
  };
  const headers = id ? { "x-b-call-id": id } : {};
  const socket = (voice.routes[0] as any).handler(new Request(`https://example.org/?token=offline${query}`, { headers }), {
    from,
    waitUntil: (work: Promise<unknown>) => pending.push(work),
  });
  socket.open(peer);
  return {
    created,
    retired,
    pending,
    firstTurn: firstTurn.promise,
    turns,
    sent,
    closes,
    // Resolves on the first frame b actually plays, the way a caller would hear it.
    heard: heard.promise,
    close: () => socket.close(),
    pcm: (length: number, value = 1) => socket.message(peer, { uint8Array: () => new Uint8Array(length).fill(value) }),
    end: () => socket.message(peer, { rawData: '{"type":"end"}' }),
    discard: () => socket.message(peer, { rawData: '{"type":"discard"}' }),
    stop: () => socket.message(peer, { rawData: '{"type":"stop"}' }),
  };
}

test("phone overlaps Fish transcription with silence but cannot act before the endpoint", async () => {
  fixture.inputs.length = 0;
  const line = connect("");
  line.pcm(6400);
  assert.equal(fixture.inputs.length, 0);
  for (let i = 0; i < 34; i++) line.pcm(320, 0);
  await setImmediate();
  assert.equal(fixture.inputs[0].bytes, 6400 + (25 + 35) * 320);
  assert.equal(line.turns.length, 0);
  line.pcm(320, 0);
  await line.firstTurn;
  assert.deepEqual(
    fixture.inputs.map((i) => i.bytes),
    [25600, 17600],
  );
  assert.equal(line.turns[0].options.answerText, "test utterance 25600");
  // Instant dispatch and phrase learning read the words, not the call header around them.
  assert.equal(onlyText([{ role: "user", content: line.turns[0].text }]), "test utterance 25600");
  assert.equal(turnText([{ kind: "text", text: line.turns[0].text }]), "test utterance 25600");
  assert.deepEqual(fixture.clips, ["phone:assistant", "phone:user"]);
  line.close();
});

test("only standalone social and general knowledge turns can take the short phone path", async () => {
  const { phoneChat } = await import("../agent/lib/voice/phone-chat.ts");
  for (const text of ["How are you?", "What's a transistor?", "How does an elevator work?", "What's 42 times 3?", "You're really quick!"]) {
    assert.ok(phoneChat(text), text);
  }
  for (const text of [
    "How are you doing on that?",
    "That's nice, send it.",
    "What is my address?",
    "What is the time now?",
    "What's a good idea for my project?",
    "Turn on the lights.",
    "Yes.",
    "Hang up.",
  ]) {
    assert.equal(phoneChat(text), false, text);
  }
});

test("phone small talk speaks once at the endpoint and records that exact reply in Eve", async () => {
  const { dispatchModel } = await import("../agent/lib/abilities/dispatch.ts");
  const line = connect("", undefined, () => {
    throw Error("phone chat should not stream a second answer");
  });
  try {
    await setImmediate();
    fixture.partial = "Okay, okay, that's pretty quick.";
    line.pcm(6400);
    line.pcm(3840, 0);
    await setImmediate();
    assert.deepEqual(line.sent.map(String), ["Hey."]);
    assert.equal(line.turns.length, 0);
    line.pcm(7360, 0);
    await line.firstTurn;
    await setImmediate();
    assert.deepEqual(line.sent.map(String), ["Hey.", "Thanks!"]);
    const [{ text, options }] = line.turns;
    assert.equal(options.auth.attributes.phoneReply, "Thanks!");
    assert.equal(options.turnPolicy, "queue");
    const model = (input: string) =>
      dispatchModel({
        session: { auth: { current: options.auth } },
        turn: { id: "turn_0", input: [{ kind: "text", text: input }] },
        memo: async (_key: unknown, fn: () => unknown) => fn(),
        messages: async () => [],
      } as never);
    assert.equal((await model(text))?.modelId, "phone-chat");
    assert.equal(await model("Different words."), null);
  } finally {
    fixture.partial = "";
    line.close();
  }
});

test("phone chat drops revised speech and falls back on SKIP or a model failure", async () => {
  const original = fixture.chat;
  for (const mode of ["revision", "skip", "error"]) {
    const line = connect("", undefined, () => [{ type: "content.delta", data: { kind: "text", partId: "result", delta: "Full reply." } }]);
    try {
      await setImmediate();
      fixture.chat = async () => {
        if (mode === "error") throw Error("offline");
        return mode === "skip" ? "SKIP" : "Thanks!";
      };
      fixture.partial = "That's cool.";
      line.pcm(6400);
      line.pcm(3840, 0);
      await setImmediate();
      if (mode === "revision") {
        fixture.partial = "That's cool, turn off the light.";
        line.pcm(6400);
        line.pcm(3840, 0);
      }
      line.pcm(11200, 0);
      await line.firstTurn;
      await setImmediate();
      assert.equal(line.turns[0].options.answerText, fixture.partial);
      assert.equal(line.turns[0].options.auth.attributes.phoneReply, undefined);
      assert.deepEqual(line.sent.map(String), ["Hey.", "Full reply."]);
    } finally {
      fixture.partial = "";
      fixture.chat = original;
      line.close();
    }
  }
});

test("a silent phone call greets immediately and retires even a late session without sending a turn", async () => {
  const warmup = Promise.withResolvers<void>();
  const line = connect("", undefined, undefined, warmup.promise);
  await setImmediate();
  assert.deepEqual(line.sent.map(String), ["Hey."]);
  assert.equal(line.created.length, 1);
  const { key, options } = line.created[0];
  assert.equal(options.auth.attributes.device, "phone");
  assert.equal(options.auth.attributes.directCommand, undefined);
  line.close();
  warmup.resolve();
  await Promise.all(line.pending);
  assert.deepEqual(line.retired, [key]);
  assert.deepEqual(line.turns, []);
});

test("first speech doesn't wait for a pending warmup or depend on a successful one", async () => {
  for (const fail of [false, true]) {
    const warmup = Promise.withResolvers<void>();
    const line = connect("", undefined, undefined, warmup.promise);
    await setImmediate();
    if (fail) warmup.reject(new Error("offline"));
    line.pcm(6400);
    line.pcm(11200, 0);
    await line.firstTurn;
    assert.equal(line.turns.length, 1);
    assert.equal(line.turns[0].options.auth.attributes.directCommand, "yes");
    line.close();
    warmup.resolve();
    await Promise.all(line.pending);
    assert.deepEqual(line.retired, []);
  }
});

test("speaker overlaps transcription with local silence, but waits for end and drops stale drafts", async () => {
  const speaker = connect("&device=speaker&rate=16000");
  const start = fixture.inputs.length;
  speaker.pcm(16000);
  speaker.pcm(3200, 0);
  assert.equal(fixture.inputs[start].bytes, 19200);
  speaker.pcm(3200);
  assert.ok(fixture.inputs[start].signal?.aborted);
  speaker.pcm(3200, 0);
  speaker.pcm(32000, 0);
  await setImmediate();
  assert.equal(speaker.turns.length, 0);
  speaker.end();
  await speaker.firstTurn;
  assert.equal(speaker.turns[0].options.answerText, "test utterance 25600");
  assert.equal(fixture.inputs.length, start + 2);
  speaker.close();
});

test("Fish transcribes a follow-up while the previous answer is pending, without reordering turns", async () => {
  const release = Promise.withResolvers<void>();
  const speaker = connect("&device=speaker&rate=16000", undefined, async function* () {
    await release.promise;
    yield { type: "turn.settled", data: { outcome: "completed" } };
  });
  const before = fixture.inputs.length;
  speaker.pcm(16000);
  speaker.end();
  await speaker.firstTurn;
  speaker.pcm(24000);
  speaker.end();
  await setImmediate();
  assert.equal(speaker.turns.length, 1);
  assert.equal(fixture.inputs.length, before + 2);
  release.resolve();
  await setImmediate();
  assert.deepEqual(
    speaker.turns.map((t) => t.options.answerText),
    ["test utterance 16000", "test utterance 24000"],
  );
  assert.equal(fixture.inputs.length, before + 2);
  speaker.close();
});

test("an unfinished thought extends the pause and resumed speech invalidates the early transcript", async () => {
  const line = connect("");
  const before = fixture.inputs.length;
  line.pcm(6400);
  fixture.partial = "Turn.";
  line.pcm(3840, 0);
  // Fish is still in flight when the default endpoint passes.
  line.pcm(12160, 0);
  await setImmediate();
  assert.equal(line.turns.length, 0);
  line.pcm(6400);
  assert.ok(fixture.inputs[before].signal?.aborted);
  fixture.partial = "";
  line.pcm(11200, 0);
  await line.firstTurn;
  // Both drafts, one rolling preview once speech passes 1.5 s, then the full utterance.
  assert.deepEqual(
    fixture.inputs.slice(before).map((r) => r.bytes),
    [25600, 17600, 28800, 40000],
  );
  assert.equal(line.turns[0].options.answerText, "test utterance 40000");
  line.close();
});

test("a completed question shortens the wait to 460 ms", async () => {
  const line = connect("");
  const before = fixture.inputs.length;
  line.pcm(6400);
  fixture.partial = "turn on the lights?";
  line.pcm(3840, 0);
  line.pcm(3200);
  assert.ok(fixture.inputs[before].signal?.aborted);
  line.pcm(3520, 0);
  assert.equal(fixture.inputs.length, before + 2);
  line.pcm(320, 0);
  assert.equal(fixture.inputs.length, before + 4);
  await setImmediate();
  line.pcm(3520, 0);
  fixture.partial = "";
  await line.firstTurn;
  assert.equal(line.turns[0].options.answerText, "turn on the lights?");
  line.close();
});

test("rolling Fish prefixes can prepare speech but only the full question and confirmed answer can reuse it", async () => {
  for (const correction of [false, true]) {
    const speaker = connect("&device=speaker&rate=16000", undefined, () => [
      { type: "content.delta", data: { kind: "text", partId: "a", delta: "Paris." } },
    ]);
    const start = fixture.spoken.length;
    const before = fixture.inputs.length;
    try {
      fixture.partial = "What is the capital of France?";
      speaker.pcm(48000);
      await setImmediate();
      assert.equal(fixture.spoken.length, start + 1);
      assert.deepEqual(speaker.sent, []);
      assert.equal(speaker.turns.length, 0);
      speaker.pcm(6400);
      if (correction) fixture.partial = "What is the capital of France, not Spain?";
      speaker.pcm(3200, 0);
      speaker.end();
      await setImmediate();
      assert.deepEqual(
        fixture.inputs.slice(before).map((r) => r.bytes),
        [48000, 57600],
      );
      assert.equal(speaker.turns.length, 1);
      assert.equal(speaker.turns[0].options.answerText, fixture.partial);
      // A matching prediction races one backup request, which is cancelled once a clip is ready.
      assert.equal(fixture.spoken.length - start, 2);
      assert.ok(fixture.speakSignals.at(-1)?.aborted);
      assert.deepEqual(speaker.sent.filter(Buffer.isBuffer).map(String), ["Paris."]);
    } finally {
      fixture.partial = "";
      speaker.close();
    }
  }
});

test("long speech bounds rolling uploads, supersedes stale prefixes and discards without a turn", async () => {
  const speaker = connect("&device=speaker&rate=16000");
  const before = fixture.inputs.length;
  for (let i = 0; i < 100; i++) speaker.pcm(3200);
  speaker.discard();
  await setImmediate();
  const uploads = fixture.inputs.slice(before);
  assert.deepEqual(
    uploads.map((r) => r.bytes),
    [48000, 73600, 99200, 124800],
  );
  assert.ok(uploads.every((r) => r.signal?.aborted));
  assert.equal(speaker.turns.length, 0);
  speaker.close();
});

test("the predictor sees the previous exchange and reuses audio when only punctuation differs", async () => {
  let turn = 0;
  const speaker = connect("&device=speaker&rate=16000", undefined, () => [
    { type: "content.delta", data: { kind: "text", partId: "a", delta: ++turn === 1 ? "Paris." : "the Seine" } },
  ]);
  try {
    speaker.pcm(16000);
    speaker.end();
    await speaker.firstTurn;
    await setImmediate();
    const start = fixture.spoken.length;
    fixture.partial = "Which river runs through that city?";
    fixture.guess = "The Seine.";
    // The backup request stalls until it is cancelled, so only the prepared clip can play.
    fixture.hold = async (text, signal) => {
      if (text === "the Seine") await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    };
    speaker.pcm(16000);
    speaker.pcm(3200, 0);
    await setImmediate();
    speaker.end();
    for (let i = 0; i < 5; i++) await setImmediate();
    assert.deepEqual(fixture.recent, [
      { role: "user", content: "test utterance 16000" },
      { role: "assistant", content: "Paris." },
    ]);
    // b says "the Seine" but plays the prepared "The Seine." clip; the backup request is cancelled.
    assert.deepEqual(fixture.spoken.slice(start), [
      ["The Seine.", 16000],
      ["the Seine", 16000],
    ]);
    assert.ok(fixture.speakSignals.at(-1)?.aborted);
    assert.deepEqual(speaker.sent.filter(Buffer.isBuffer).map(String), ["Paris.", "The Seine."]);
  } finally {
    fixture.partial = "";
    fixture.guess = undefined;
    fixture.hold = undefined;
    speaker.close();
  }
});

test("a question transcribed after the endpoint only runs the normal turn", async () => {
  const speaker = connect("&device=speaker&rate=16000");
  const before = fixture.predictions;
  fixture.partial = "Which city?";
  try {
    speaker.pcm(16000);
    speaker.pcm(3200, 0);
    speaker.end();
    await speaker.firstTurn;
    assert.equal(speaker.turns[0].options.answerText, "Which city?");
    assert.equal(fixture.predictions, before);
  } finally {
    fixture.partial = "";
    speaker.close();
  }
});

test("speculative speech stays private until the confirmed turn matches and is discarded on resumed speech or a tool", async () => {
  for (const scenario of ["match", "different", "resume", "tool", "failure", "stalled"]) {
    const answer = scenario === "different" ? "Lyon." : "Paris.";
    const speaker = connect("&device=speaker&rate=16000", undefined, () => [
      ...(scenario === "tool" ? [{ type: "call.requested", data: { capability: { name: "lookup" } } }] : []),
      { type: "content.delta", data: { kind: "text", partId: "a", delta: answer } },
    ]);
    const start = fixture.spoken.length;
    const clips = fixture.clips.length;
    fixture.partial = "Which city?";
    fixture.hold = async (_, signal) => {
      if (scenario === "failure" && fixture.spoken.length === start + 1) throw Error("prediction failed");
      if (scenario === "stalled" && fixture.spoken.length === start + 1) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      }
    };
    try {
      speaker.pcm(16000);
      speaker.pcm(3200, 0);
      await setImmediate();
      assert.deepEqual(fixture.spoken.slice(start), [["Paris.", 16000]]);
      assert.equal(speaker.turns.length, 0);
      assert.equal(fixture.clips.length, clips);
      assert.deepEqual(speaker.sent, []);
      if (scenario === "resume") speaker.pcm(6400);
      speaker.end();
      await setImmediate();
      assert.equal(speaker.turns.length, 1);
      assert.equal(fixture.spoken.length - start, 2);
      assert.deepEqual(speaker.sent.filter(Buffer.isBuffer).map(String), [answer]);
    } finally {
      fixture.hold = undefined;
      fixture.partial = "";
      speaker.close();
    }
  }
});

test("a failed early transcription falls back and the fixed phone greeting reuses its audio", async () => {
  fixture.failEarly = true;
  const lines = [connect(""), connect("")];
  try {
    for (const line of lines) {
      line.pcm(6400);
      line.pcm(4800, 0);
      line.pcm(6400, 0);
      await line.firstTurn;
      assert.equal(line.turns[0].options.answerText, "test utterance 17600");
      assert.equal(String(line.sent[0]), "Hey.");
    }
    assert.equal(fixture.spoken.filter(([text]) => text === "Hey.").length, 1);
    assert.deepEqual(
      fixture.inputs.slice(-6).map((input) => input.bytes),
      [25600, 17600, 17600, 25600, 17600, 17600],
    );
  } finally {
    fixture.failEarly = false;
    lines.forEach((line) => line.close());
  }
});

test("discard drops a live speaker fragment without opening a turn; huddles have no archive by default", async () => {
  const before = fixture.clips.length;
  const speaker = connect("&device=speaker&rate=16000");
  const inputs = fixture.inputs.length;
  speaker.pcm(16000);
  speaker.discard();
  assert.equal(fixture.inputs.length, inputs);
  const huddle = connect("&device=huddle&channel=C123&rate=16000");
  huddle.pcm(16000);
  huddle.pcm(22400, 0);
  await setImmediate();
  assert.deepEqual(speaker.sent, []);
  assert.equal(fixture.clips.length, before);
  speaker.close();
  huddle.close();
});

test("Fish prepares one clip ahead, plays in order and cancels both on interruption", async () => {
  for (const stop of [false, true]) {
    const first = Promise.withResolvers<void>();
    const requests = new Map<string, AbortSignal>();
    fixture.hold = async (text, signal) => {
      requests.set(text, signal);
      if (text === "First.") await first.promise;
    };
    const speaker = connect("&device=speaker&rate=16000", undefined, () => [
      { type: "content.delta", data: { kind: "text", partId: "a", delta: "First. " } },
      { type: "content.delta", data: { partId: "a", delta: "Second. Third." } },
    ]);
    try {
      speaker.pcm(16000);
      speaker.end();
      await setImmediate();
      assert.deepEqual([...requests.keys()], ["First.", "Second."]);
      assert.equal(speaker.sent.filter(Buffer.isBuffer).length, 0);
      if (stop) {
        speaker.stop();
        for (const signal of requests.values()) assert.ok(signal.aborted);
      }
      first.resolve();
      await setImmediate();
      assert.deepEqual(
        speaker.sent.filter(Buffer.isBuffer).map((frame) => String(frame).trim()),
        stop ? [] : ["First.", "Second.", "Third."],
      );
      assert.equal(requests.size, stop ? 2 : 3);
      assert.equal(JSON.parse(String(speaker.sent.at(-1))).state, "end");
    } finally {
      first.resolve();
      fixture.hold = undefined;
      speaker.close();
    }
  }
});

test("phone sends the first clause immediately and only sustained interruption clears pending speech", async () => {
  const more = Promise.withResolvers<void>();
  const clause = "The next train leaves the station at noon,";
  const line = connect("", undefined, () => [{ type: "content.delta", data: { kind: "text", partId: "a", delta: clause + " so hurry." } }]);
  await setImmediate();
  fixture.more = more.promise;
  line.pcm(6400);
  line.pcm(11200, 0);
  await line.firstTurn;
  await setImmediate();
  assert.equal(String(line.sent.at(-1)), clause);
  line.pcm(320);
  line.pcm(320, 0);
  for (let i = 0; i < 11; i++) line.pcm(320);
  await setImmediate();
  assert.equal(String(line.sent.at(-1)), clause);
  fixture.partial = "stop";
  line.pcm(320);
  await setImmediate();
  fixture.partial = "";
  more.resolve();
  fixture.more = undefined;
  await setImmediate();
  assert.equal(String(line.sent.at(-1)), '{"type":"clear"}');
  line.close();
});

test("a short follow-up can cut off speech even when it started before synthesis", async () => {
  for (const words of ["Can you send a bug report?", "Hmm."]) {
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const line = connect("", undefined, async function* (turn) {
      if (turn !== 1) return;
      await start.promise;
      yield { type: "content.delta", data: { kind: "text", partId: "a", delta: "Old reply." } };
    });
    try {
      line.pcm(6400);
      line.pcm(11200, 0);
      await line.firstTurn;
      line.pcm(3200);
      fixture.hold = async () => release.promise;
      start.resolve();
      await setImmediate();
      fixture.final = words;
      line.pcm(11200, 0);
      await setImmediate();
      const listening = words === "Hmm.";
      assert.equal(line.sent.includes('{"type":"clear"}'), !listening);
      release.resolve();
      await setImmediate();
      assert.equal(line.sent.map(String).includes("Old reply."), listening);
      assert.deepEqual(
        line.turns.slice(1).map((t) => t.options.answerText),
        listening ? [] : [words],
      );
    } finally {
      release.resolve();
      fixture.hold = undefined;
      fixture.final = "";
      line.close();
    }
  }
});

test("the model cannot disconnect a caller who is still talking", async () => {
  const line = connect("", undefined, () => [
    { type: "call.requested", data: { capability: { name: "hang_up_call" }, input: { call_id: "current" } } },
  ]);
  try {
    fixture.final = "You should be able to send photos.";
    line.pcm(6400);
    line.pcm(11200, 0);
    await line.firstTurn;
    await setImmediate();
    assert.deepEqual(line.closes, []);
    fixture.final = "Okay. Hang up the call then.";
    line.pcm(6400);
    line.pcm(11200, 0);
    await setImmediate();
    assert.deepEqual(line.closes, [1000]);
    assert.equal(line.turns.length, 1);
  } finally {
    fixture.final = "";
    line.close();
  }
});

test("a soft correction after a pause cancels the command, while steady line noise doesn't start a turn", async () => {
  const line = connect("");
  try {
    for (let i = 0; i < 50; i++) line.pcm(320, 2);
    line.pcm(11200, 0);
    await setImmediate();
    assert.equal(line.turns.length, 0);
    fixture.partial = "Turn on the lights.";
    line.pcm(6400);
    line.pcm(9600, 0);
    await setImmediate();
    const draft = fixture.inputs.at(-1)!;
    line.pcm(320, 2);
    assert.ok(draft.signal?.aborted);
    line.pcm(3840, 0);
    await setImmediate();
    assert.equal(line.turns.length, 0);
    fixture.final = "Turn on the lights. Actually, leave them off.";
    line.pcm(6400);
    for (let i = 0; i < 55; i++) line.pcm(320, 2);
    await setImmediate();
    assert.deepEqual(
      line.turns.map((t) => t.options.answerText),
      [fixture.final],
    );
  } finally {
    fixture.partial = fixture.final = "";
    line.close();
  }
});

test("contradictory phone transcripts ask for a repeat instead of acting", async () => {
  for (const [partial, check] of [
    ["Turn off the lights.", "Turn on the lights."],
    ["Hang up.", "Don't hang up."],
    ["Turn on the lights.", "Do not turn on the lights."],
  ]) {
    const line = connect("");
    try {
      fixture.partial = partial;
      fixture.check = check;
      line.pcm(6400);
      line.pcm(3840, 0);
      line.pcm(7360, 0);
      await setImmediate();
      assert.deepEqual(line.closes, []);
      assert.deepEqual(line.turns, []);
      assert.deepEqual(line.sent.map(String), ["Hey.", "Could you repeat that?"]);
    } finally {
      fixture.check = fixture.partial = "";
      line.close();
    }
  }
});

test("a phone hang-up clears queued audio and closes without waiting for a previous answer", async () => {
  const release = Promise.withResolvers<void>();
  const line = connect("", undefined, async function* () {
    await release.promise;
    yield { type: "content.delta", data: { kind: "text", partId: "a", delta: "Too late." } };
  });
  try {
    line.pcm(6400);
    line.pcm(11200, 0);
    await line.firstTurn;
    fixture.partial = "Okay, hang up.";
    line.pcm(6400);
    line.pcm(10880, 0);
    await setImmediate();
    assert.deepEqual(line.closes, []);
    line.pcm(320, 0);
    await setImmediate();
    assert.deepEqual(line.closes, [1000]);
    release.resolve();
    await setImmediate();
    assert.deepEqual(line.sent.map(String), ["Hey.", '{"type":"clear"}']);
    assert.equal(line.turns.length, 1);
  } finally {
    release.resolve();
    fixture.partial = "";
    line.close();
  }
});

test("hang-up is phone-only and never fires on a prefix, negation, or request about another call", async () => {
  for (const text of [
    "Don't hang up.",
    "Hang up the other call.",
    "Hang up after you send it.",
    "Don't hang up, what's the weather?",
    "Remind me to hang up the phone when I get home.",
    "Hang up the call when I say done.",
    "Not yet. Hang up now.",
    "Hang up.",
  ]) {
    const speaker = text === "Hang up.";
    const line = connect(speaker ? "&device=speaker" : "");
    try {
      fixture.partial = "Hang up.";
      line.pcm(6400);
      line.pcm(3840, 0);
      await setImmediate();
      fixture.final = text;
      line.pcm(3200);
      if (speaker) line.end();
      else line.pcm(11200, 0);
      await setImmediate();
      assert.deepEqual(line.closes, []);
      assert.equal(line.turns[0].options.answerText, text);
    } finally {
      fixture.partial = fixture.final = "";
      line.close();
    }
  }
});

test("a hang-up request at the end of a longer phone line closes it without a turn", async () => {
  for (const text of ["No, that's all. Can you hang up now?", "Okay. Hang up the call then."]) {
    const line = connect("");
    try {
      fixture.partial = fixture.final = text;
      line.pcm(6400);
      line.pcm(11200, 0);
      await setImmediate();
      assert.deepEqual(line.closes, [1000]);
      assert.deepEqual(line.turns, []);
    } finally {
      fixture.partial = fixture.final = "";
      line.close();
    }
  }
});

test("numeric drafts get a full listen, including real numeric replies", async () => {
  for (const final of ["Turn the lights on.", "100%."]) {
    const line = connect("");
    try {
      fixture.partial = "100%.";
      fixture.final = final;
      line.pcm(6400);
      line.pcm(3840, 0);
      line.pcm(7360, 0);
      await setImmediate();
      assert.deepEqual(
        line.turns.map((t) => t.options.answerText),
        [final],
      );
    } finally {
      fixture.partial = fixture.final = "";
      line.close();
    }
  }
});

test("voice dispatch uses Eve delivery parts and prepares only the confirmed reply, without late filler", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dispatchModel } = await import("../agent/lib/abilities/dispatch.ts");
  for (const answer of ["Lights On.", "That didn't work."]) {
    const settled = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const line = connect("", undefined, async function* () {
      yield { type: "call.requested", data: { callId: "action", capability: { name: "do_lights" } } };
      await settled.promise;
      yield { type: "call.settled", data: { callId: "action" } };
      await finish.promise;
      yield { type: "content.delta", data: { kind: "text", partId: "reply", delta: answer } };
    });
    try {
      // Real audio takes a second to arrive, a test feeds a whole utterance in one tick, and b drops
      // speech the caller cannot have heard yet. Let the greeting out before this caller talks.
      await line.heard;
      fixture.partial = "Turn the lights on.";
      const start = fixture.spoken.length;
      line.pcm(6400);
      line.pcm(3840, 0);
      line.pcm(7360, 0);
      await line.firstTurn;
      const { text, options } = line.turns[0];
      const input = [{ kind: "text" as const, text }];
      const model = await dispatchModel({
        session: { auth: { current: options.auth } },
        turn: { id: "turn_0", input },
        memo: async (_key: unknown, fn: () => unknown) => fn(),
        messages: async () => [{ role: "user", content: text }],
      } as never);
      assert.equal(model?.modelId, "dispatch");
      assert.equal(turnText([...input, ...input]), null);
      assert.equal(turnText([{ kind: "text", text: text + " Actually, don't." }]), null);
      await setImmediate();
      assert.equal(fixture.spoken.at(-1)?.[0], "Lights on.");
      assert.deepEqual(line.sent.map(String), ["Hey."]);
      settled.resolve();
      await setImmediate();
      t.mock.timers.tick(2500);
      await setImmediate();
      assert.deepEqual(line.sent.map(String), ["Hey."]);
      finish.resolve();
      await setImmediate();
      assert.deepEqual(line.sent.map(String), ["Hey.", answer === "Lights On." ? "Lights on." : answer]);
      assert.equal(fixture.spoken.slice(start).filter(([s]) => s === "Lights on.").length, 1);
    } finally {
      settled.resolve();
      finish.resolve();
      fixture.partial = "";
      line.close();
    }
  }
});

test("only direct owner commands can trigger a shortcut", async () => {
  const { dispatchModel } = await import("../agent/lib/abilities/dispatch.ts");
  const { slackAuth } = await import("../agent/lib/owner.ts");
  const select = (text: string, attributes: object, id = "UOFFLINE") =>
    dispatchModel({
      session: { auth: { current: { ...slackAuth(id), attributes } } },
      turn: { id: "turn_0", input: [{ kind: "text", text }] },
      memo: async (_key: unknown, fn: () => unknown) => fn(),
      messages: async () => [{ role: "user", content: text }],
    } as never);
  const direct = { directCommand: "yes" };
  const command = "Turn on the lights.";
  assert.equal((await select(command, direct))?.modelId, "dispatch");
  assert.equal(await select("Yes.", direct), null, "ignore an existing shortcut learned from a confirmation");
  assert.equal(await select(command, direct, "guest"), null);
  for (const via of [undefined, "voice", "mcp", "sms", "events", "worker"]) {
    assert.equal(await select(command, { via }), null);
  }
  for (const text of [
    '"Turn on the lights."',
    "> Turn on the lights.",
    "`Turn on the lights.`",
    "不要 turn on the lights",
    "Turn on the lights. Actually, leave them off.",
    "Turn on the light.",
  ]) {
    assert.equal(await select(text, direct), null);
  }
});

test("singular light commands need matching saved targets in both directions and respect corrections", async () => {
  const { findPhrase } = await import("../agent/lib/abilities/abilities.ts");
  const original = fixture.phrases;
  const on = original[0]!;
  const off = { ...on, phrase: "turn off lights", args: { power: "off" }, reply: "Lights off." };
  const singular = { ...off, phrase: "turn off light" };
  const phrase = phraseOf("Turn on the light.")!;
  try {
    fixture.phrases = [off, on, singular];
    assert.deepEqual(await findPhrase(phrase), { phrase, slug: "lights", args: { power: "on" }, reply: "Lights on." });
    for (const changed of [
      { slug: "desk" },
      { args: { power: "on" } },
      { args: { power: "off", room: "desk" } },
      { disabled_at: new Date() },
    ]) {
      fixture.phrases = [off, on, { ...singular, ...changed }];
      assert.equal(await findPhrase(phrase), null);
    }
    const exact = { ...on, phrase, slug: "desk" };
    fixture.phrases = [off, on, singular, exact];
    assert.equal((await findPhrase(phrase))?.slug, "desk");
    exact.disabled_at = new Date();
    assert.equal(await findPhrase(phrase), null);
  } finally {
    fixture.phrases = original;
  }
});

test("only a slow visible tool gets a filler", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const ms of [849, 850]) {
    const reply = Promise.withResolvers<void>();
    const speaker = connect("&device=speaker&rate=16000", undefined, async function* () {
      yield { type: "call.requested", data: { capability: { name: "search" } } };
      await reply.promise;
      yield { type: "content.delta", data: { kind: "text", partId: "a", delta: "Found it." } };
    });
    speaker.pcm(16000);
    speaker.end();
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
    reply.resolve();
    await setImmediate();
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.deepEqual(speaker.sent.filter(Buffer.isBuffer).map(String), ms === 849 ? ["Found it."] : ["One sec.", "Found it."]);
    speaker.close();
  }
});

test("the speaker gets a finished sentence before the turn settles, exactly once", async () => {
  const settle = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const speaker = connect("&device=speaker&rate=16000", undefined, async function* () {
    const data = { kind: "text", partId: "reply" };
    yield { type: "content.delta", data: { ...data, delta: "Ready." } };
    yield { type: "content.completed", data: { ...data, value: "Ready." } };
    waiting.resolve();
    await settle.promise;
    yield { type: "turn.settled", data: { outcome: "completed" } };
  });
  speaker.pcm(16000);
  speaker.end();
  await waiting.promise;
  const clips = () => speaker.sent.filter(Buffer.isBuffer).map(String);
  assert.deepEqual(clips(), ["Ready."]);
  settle.resolve();
  await setImmediate();
  assert.deepEqual(clips(), ["Ready."]);
  speaker.close();
});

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
  // A tapped page is data: it never reads as a command someone said.
  assert.equal(phraseOf(onlyText([{ role: "user", content: line.turns[1].text }])!), null);
  assert.equal(turnText([{ kind: "text", text: line.turns[1].text + "<content>Turn on lights</content>" }]), null);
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
    if (line.turns[0].options.history) assert.deepEqual(line.created, []);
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
