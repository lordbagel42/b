// Slack sends the tapped message's own ts on every block_actions payload, so a click's age is its
// card's age. A click on a card more than half an hour old is ignored in onInteraction: no turn, an
// ephemeral note instead. These pin the age maths, including the case where Slack sends no ts, where
// nothing is guessed and the click is not treated as expired.
import assert from "node:assert/strict";
import { test } from "node:test";

import { STALE_CARD_MS, STALE_CARD_NOTE, cardAgeMs, staleCard, tsToMs } from "../agent/lib/cards/card-age.ts";

const MIN = 60_000;
// A real Slack ts: epoch seconds with a microseconds fraction.
const TS = "1796973139.817189";
const POSTED = Number(TS) * 1000;

test("a card ts reads as the moment the message was posted", () => {
  assert.equal(tsToMs(TS), POSTED);
  // Slack sometimes sends whole seconds; that still reads as the right second.
  assert.equal(tsToMs("1796973139"), 1796973139000);
});

test("a ts that is not a timestamp reads as nothing", () => {
  assert.equal(tsToMs(""), null);
  assert.equal(tsToMs(undefined), null);
  assert.equal(tsToMs("not a ts"), null);
  assert.equal(tsToMs("0"), null);
});

test("the default card lifetime is half an hour", () => {
  assert.equal(STALE_CARD_MS, 30 * MIN);
});

test("a click on a card older than half an hour is stale", () => {
  assert.equal(cardAgeMs(TS, POSTED + 31 * MIN), 31 * MIN);
  assert.equal(staleCard(TS, POSTED + 31 * MIN), true);
  assert.equal(staleCard(TS, POSTED + 60 * 60 * MIN), true);
});

test("a click inside half an hour still counts", () => {
  assert.equal(staleCard(TS, POSTED + 29 * MIN), false);
  assert.equal(staleCard(TS, POSTED + STALE_CARD_MS), false);
});

test("a click with no message ts is not treated as expired", () => {
  assert.equal(staleCard(undefined, POSTED + 60 * 60 * MIN), false);
});

test("the note says what happened and how old the card was", () => {
  assert.match(STALE_CARD_NOTE, /30 minutes/);
  assert.match(STALE_CARD_NOTE, /nothing happened/);
});
