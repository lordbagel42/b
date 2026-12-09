import { defineAgent } from "eve";

export default defineAgent({
  // DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come back faster.
  model: "deepseek/deepseek-v4.1-flash",
  // Even at its default effort it reasons a few hundred tokens before a one-line chat reply, which
  // adds seconds to every message; the owner wants plain talking to feel instant.
  reasoning: "none",
});
