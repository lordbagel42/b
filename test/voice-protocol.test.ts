import assert from "node:assert/strict";
import { test } from "node:test";

process.env.B_VOICE_TOKEN = "offline";
const { clientEvent, connection } = await import("../agent/lib/voice/voice-protocol.ts");

const request = (query: string, headers: Record<string, string> = {}) =>
  connection(new Request(`https://example.org/eve/v1/voice/stream${query}`, { headers }));
const bearer = { authorization: "Bearer offline" };

test("the socket takes the token as a bearer header or a query parameter, and nothing else", () => {
  for (const refused of [request(""), request("?token=wrong"), request("?token="), request("", { authorization: "Bearer wrong" })]) {
    assert.deepEqual(refused, { refused: "unauthorized" });
  }
  assert.ok("device" in request("", bearer));
  assert.ok("device" in request("?token=offline"));
  // A header that is present decides: the query token is only for clients that can't set one.
  assert.deepEqual(request("?token=offline", { authorization: "Bearer wrong" }), { refused: "unauthorized" });
});

test("each client's connection reads as its device, rate, call ID and recording consent", () => {
  // phone/bridge.py, speaker/b_speaker.py and huddle/bridge.mjs, as they connect.
  assert.deepEqual(request("?rate=8000", { ...bearer, "x-b-call-id": "abc" }), {
    device: "phone",
    channel: undefined,
    rate: 8000,
    recorded: true,
    callId: "abc",
  });
  assert.deepEqual(request("?rate=16000&device=speaker", bearer), {
    device: "speaker",
    channel: undefined,
    rate: 16000,
    recorded: true,
    callId: null,
  });
  const huddle = "?rate=16000&device=huddle&channel=C123&token=offline";
  assert.deepEqual(request(huddle), { device: "huddle", channel: "C123", rate: 16000, recorded: false, callId: null });
  assert.equal((request(huddle, { "x-b-recording-consent": "all" }) as { recorded: boolean }).recorded, true);
  assert.deepEqual(request("?device=huddle&channel=nope", bearer), { refused: "a huddle needs ?channel=C…" });
  assert.deepEqual(request("?device=huddle", bearer), { refused: "a huddle needs ?channel=C…" });
});

test("only the speaker ends, discards and stops, and only a huddle names who is talking", () => {
  const event = (device: "phone" | "speaker" | "huddle", text: string) => clientEvent({ device } as never, text);
  const nothing = { end: false, discard: false, stop: false, talking: undefined };
  assert.deepEqual(event("speaker", '{"type": "end"}'), { ...nothing, end: true });
  assert.deepEqual(event("speaker", '{"type": "discard"}'), { ...nothing, discard: true });
  assert.deepEqual(event("speaker", '{"type": "stop"}'), { ...nothing, stop: true });
  assert.deepEqual(event("phone", '{"type": "end"}'), nothing);
  assert.deepEqual(event("huddle", '{"type":"speaker","id":"U0123ABCDE"}'), { ...nothing, talking: { id: "U0123ABCDE" } });
  // Someone the bridge couldn't identify clears who was talking before.
  assert.deepEqual(event("huddle", '{"type":"speaker","id":null}'), { ...nothing, talking: { id: undefined } });
  assert.deepEqual(event("speaker", '{"type":"speaker","id":"U0123ABCDE"}'), nothing);
});
