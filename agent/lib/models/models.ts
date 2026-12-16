// The model ids b's model selection, fallback watchdog, and compaction share.

// DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come
// back faster. It is the non-ultrafast model: what background workers always run, what an
// `ultrafast(on: false)` opt-out selects, and what the ultrafast watchdog falls back to.
export const DEEPSEEK_MODEL_ID = "deepseek/deepseek-v4.1-flash";

// Ultrafast is Fireworks Nexus "auto", set up in the AI Gateway as a private model behind the
// virtual model "fireworks", which falls back to DeepSeek V4.1 Flash.
export const FIREWORKS_MODEL_ID = "vmc/fireworks";

// A private Gateway model is not in the catalog, so eve needs its window declared. Every model
// Nexus routes to has at least 1M tokens.
export const FIREWORKS_CONTEXT_WINDOW_TOKENS = 1_000_000;
