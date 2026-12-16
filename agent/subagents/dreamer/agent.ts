import { defineAgent } from "eve";

// The dream's reader. Kimi K3.1 Pro is the longest-context model the owner's Token Pass covers (1M
// tokens), so a dream reads a whole day of conversations in a single request instead of paging
// through them, and costs no AI Gateway credit. Started only by the dream tool, which hands it the
// window; it reports findings and writes nothing itself, because applying them belongs where
// memory's tools live.
export default defineAgent({
  description: "Reads a long window of b's conversations and reports what belongs in long-term memory.",
  tool: false,
  model: "moonshotai/kimi-k3.1-pro",
  modelContextWindowTokens: 1_000_000,
});
