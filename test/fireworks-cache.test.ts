// Runs b's Fireworks prompt-cache key helper: root sessions key on themselves, delegated
// sessions on their root conversation, and the env kill switch leaves the option out.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fireworksCacheProviderOptions } from "../agent/lib/models/fireworks-cache.ts";

test("root session uses its own id", () => {
  assert.deepEqual(fireworksCacheProviderOptions({ id: "root-1" }, {}), {
    fireworks: { prompt_cache_key: "root-1" },
  });
});

test("delegated session uses its root session id", () => {
  assert.deepEqual(
    fireworksCacheProviderOptions({ id: "child-1", parent: { rootSessionId: "root-1" } }, {}),
    { fireworks: { prompt_cache_key: "root-1" } },
  );
});

test("B_FIREWORKS_CACHE_KEY=0 returns undefined", () => {
  assert.equal(
    fireworksCacheProviderOptions({ id: "root-1" }, { B_FIREWORKS_CACHE_KEY: "0" }),
    undefined,
  );
});

test("no session returns undefined", () => {
  assert.equal(fireworksCacheProviderOptions(undefined, {}), undefined);
});
