import assert from "node:assert/strict";
import { test } from "node:test";
import { filterKey, matches, normalize, parseBody } from "../agent/lib/satellites/sources.ts";

const received = new Date("2026-12-16T00:00:00Z");

test("events from common services are named without configuration", () => {
  const ha = normalize(
    { event_type: "state_changed", time_fired: "2026-12-15T10:00:00+00:00", data: { entity_id: "light.kitchen" } },
    {},
    received,
  );
  assert.deepEqual([ha.name, ha.subject, ha.at], ["state_changed", "light.kitchen", "2026-12-15T10:00:00.000Z"]);

  const particle = normalize({ event: "temp", coreid: "e00fce68", published_at: "2026-12-15T10:00:01Z", data: "21.5" }, {}, received);
  assert.deepEqual([particle.name, particle.subject], ["temp", "e00fce68"]);

  // A source's own paths win over the common spellings.
  const custom = normalize(
    { type: "wrong", kind: "push", repo: { full_name: "o/r" } },
    { name: "kind", subject: "repo.full_name" },
    received,
  );
  assert.deepEqual([custom.name, custom.subject, custom.at], ["push", "o/r", received.toISOString()]);
});

test("an event without an ID gets one from its content, so a retry is the same event", () => {
  const body = { event: "temp", data: "1" };
  assert.equal(normalize(body, {}, received).id, normalize(body, {}, received).id);
  assert.notEqual(normalize(body, {}, received).id, normalize({ event: "temp", data: "2" }, {}, received).id);
});

test("filters match names and subjects as globs and body paths by value", () => {
  const door = normalize(
    {
      event_type: "state_changed",
      data: { entity_id: "binary_sensor.front_door", new_state: { state: "on", attributes: { battery: 80 } } },
    },
    {},
    received,
  );
  assert.ok(matches({}, door));
  assert.ok(matches({ name: "STATE_*", subject: "binary_sensor.front_*" }, door));
  assert.ok(matches({ where: { "data.new_state.state": "on", "data.new_state.attributes.battery": 80 } }, door));
  assert.ok(!matches({ subject: "binary_sensor.back_*" }, door));
  assert.ok(!matches({ where: { "data.new_state.state": "off" } }, door));
  // Numbers compare exactly, not as text, and a missing path never matches.
  assert.ok(!matches({ where: { "data.new_state.attributes.battery": "8" } }, door));
  assert.ok(!matches({ where: { "data.old_state.state": "*" } }, door));
  // Regex characters in a pattern are literal.
  assert.ok(!matches({ subject: "binary_sensor.front.door" }, normalize({ subject: "binary_sensorXfrontXdoor" }, {}, received)));
});

test("the same filter written in another key order has one key", () => {
  assert.equal(
    filterKey({ subject: "a", name: "b", where: { y: 1, x: 2 } }),
    filterKey({ where: { x: 2, y: 1 }, name: "b", subject: "a" }),
  );
});

test("bodies arrive as one object, an array, or NDJSON", () => {
  assert.deepEqual(parseBody("", null), []);
  assert.deepEqual(parseBody('{"a":1}', "application/json"), [{ a: 1 }]);
  assert.deepEqual(parseBody('[{"a":1},{"a":2}]', null), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(parseBody('{"a":1}\n\n{"a":2}\n', "application/x-ndjson"), [{ a: 1 }, { a: 2 }]);
  assert.throws(() => parseBody("nope", null));
});
