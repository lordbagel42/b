import { defineInstrumentation } from "eve/instrumentation";

import { connectTokenStore } from "../lib/connect-tokens.js";

// Instrumentation loads on every instance at startup, before any turn or webhook asks for a token,
// so this is where the patched Connect SDK learns about the shared token store.
export default defineInstrumentation({
  setup() {
    (globalThis as Record<symbol, unknown>)[Symbol.for("vercel.connect.tokenStore")] = connectTokenStore;
  },
});
