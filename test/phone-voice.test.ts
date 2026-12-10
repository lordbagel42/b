// Runs the phone-voice preset against a local mock of the ElevenLabs agent PATCH, so the check is
// that the right body goes out and that a stored value we did not ask for is caught, not trusted.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";

const { PHONE_VOICES, applyPhoneVoice, phoneVoicePatch } = await import("../agent/lib/phone-voice.ts");

let base = "";
let lastRequest: { method?: string; url?: string; key?: string; body?: any } = {};
// What the mock reports back as stored; tests change this to fake a silent no-op.
let stored: Record<string, unknown> = {};
let status = 200;

const server = createServer(async (request: IncomingMessage, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
  lastRequest = { method: request.method, url: request.url, key: request.headers["xi-api-key"] as string, body };
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ conversation_config: { tts: stored } }));
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});

after(() => server.close());

test("the patch carries the preset's voice, model and telephony format", () => {
  const body = phoneVoicePatch(PHONE_VOICES.jarvis) as any;
  assert.equal(body.conversation_config.tts.voice_id, PHONE_VOICES.jarvis.voiceId);
  assert.equal(body.conversation_config.tts.model_id, PHONE_VOICES.jarvis.modelId);
  // The bridge speaks 8 kHz PCM; anything else would be silent or chipmunky on a call.
  assert.equal(body.conversation_config.tts.agent_output_audio_format, "pcm_8000");
});

test("a dry run sends nothing", async () => {
  lastRequest = {};
  const result = await applyPhoneVoice("george", { dryRun: true, apiBase: base });
  assert.equal(result.dryRun, true);
  assert.deepEqual(lastRequest, {});
});

test("it PATCHes the agent and returns what was stored", async () => {
  stored = { voiceId: PHONE_VOICES.george.voiceId, modelId: PHONE_VOICES.george.modelId, stability: 0.5 };
  status = 200;
  const result = await applyPhoneVoice("george", { apiKey: "sk_test", apiBase: base });
  assert.equal(lastRequest.method, "PATCH");
  assert.match(String(lastRequest.url), /^\/v1\/convai\/agents\/agent_/);
  assert.equal(lastRequest.key, "sk_test");
  assert.equal((lastRequest.body as any).conversation_config.tts.voice_id, PHONE_VOICES.george.voiceId);
  assert.equal(result.dryRun, false);
  assert.equal(result.voice.voiceId, PHONE_VOICES.george.voiceId);
});

test("a stored voice that is not the one asked for is an error, not a shrug", async () => {
  // The dashboard-pinned voice case: the PATCH returns 200 and nothing changed.
  stored = { voiceId: PHONE_VOICES.river.voiceId };
  status = 200;
  await assert.rejects(applyPhoneVoice("jarvis", { apiKey: "sk_test", apiBase: base }), /requested .* but ElevenLabs reports/);
});

test("a rejected request surfaces ElevenLabs' own message", async () => {
  stored = {};
  status = 401;
  await assert.rejects(applyPhoneVoice("jarvis", { apiKey: "sk_nope", apiBase: base }), /401/);
  status = 200;
});

test("no key and no dry run is an error with the way out", async () => {
  const saved = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    await assert.rejects(applyPhoneVoice("jarvis", { apiBase: base }), /ELEVENLABS_API_KEY is not set; pass --dry-run/);
  } finally {
    if (saved !== undefined) process.env.ELEVENLABS_API_KEY = saved;
  }
});
