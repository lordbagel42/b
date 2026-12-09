import { defineAgent } from "eve";

// Started only by the on_satellite tool, which picks the machine this helper runs on.
export default defineAgent({
  description: "Works on one of b's Satellites as root.",
  tool: false,
  // Helpers read screenshots and photos too, and DeepSeek V4.1 Flash handles images.
  model: "deepseek/deepseek-v4.1-flash",
});
