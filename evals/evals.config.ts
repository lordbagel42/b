import { defineEvalConfig } from "eve/evals";

// Run against the live agent so speed checks measure what he hears:
//   EVE_EVAL_AUTH_TOKEN=$B_EVAL_TOKEN pnpm eval --url https://b.raygen.dev
// The token makes the eval act as the owner (channels/eve.ts). Its do_ calls dry-run, and each eval
// stubs the connection tools it might reach, so nothing in the house actually changes.
export default defineEvalConfig({
  maxConcurrency: 2,
  timeoutMs: 60_000,
});
