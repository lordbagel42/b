// A page takes taps for half an hour by default. These are the predicate the tap route gates on
// (agent/channels/pages.ts rejects with isOpen), so a page past its deadline cannot start a turn
// while one still inside it can. No database: a page row is a plain object here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_PAGE_HOURS, isExpired, isOpen, type Page } from "../agent/lib/pages/pages.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 13, 3, 0, 0);

function page(overrides: Partial<Page> = {}): Page {
  return {
    id: "page-1",
    sessionId: "session-1",
    auth: null,
    title: "Weekend ramen",
    elements: [{ type: "button", id: "pick", label: "Pick this one" }],
    once: false,
    expiresAt: new Date(T0 + DEFAULT_PAGE_HOURS * 60 * MIN),
    closedAt: null,
    tappedLabel: null,
    tappedAt: null,
    ...overrides,
  };
}

test("the default page lifetime is half an hour", () => {
  assert.equal(DEFAULT_PAGE_HOURS, 0.5);
});

test("a page older than the default lifetime takes no tap", () => {
  const old = page();
  const later = T0 + 31 * MIN;
  assert.equal(isExpired(old, later), true);
  assert.equal(isOpen(old, later), false);
});

test("a page still inside the default lifetime takes the tap", () => {
  const fresh = page();
  const later = T0 + 29 * MIN;
  assert.equal(isExpired(fresh, later), false);
  assert.equal(isOpen(fresh, later), true);
});

test("the exact deadline counts as expired, so the half hour is the last tappable moment", () => {
  const at = page();
  const deadline = at.expiresAt.getTime();
  assert.equal(isOpen(at, deadline - 1), true);
  assert.equal(isOpen(at, deadline), false);
});

test("an explicit longer lifetime is honoured, so 72 hours still takes a tap tomorrow", () => {
  const long = page({ expiresAt: new Date(T0 + 72 * 60 * MIN) });
  assert.equal(isOpen(long, T0 + 24 * 60 * MIN), true);
});

test("a page something closed early reads closed, not expired", () => {
  const closed = page({ closedAt: new Date(T0 + 5 * MIN) });
  assert.equal(isOpen(closed, T0 + 6 * MIN), false);
  assert.equal(isExpired(closed, T0 + 6 * MIN), false);
});
