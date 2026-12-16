import { defineAgent } from "eve";
import { DEEPSEEK_MODEL_ID } from "../../lib/models/models.js";

// Started only by the on_satellite tool, which picks the machine this helper runs on.
export default defineAgent({
  description: "Works on one of b's Satellites as root.",
  tool: false,
  // Helpers read screenshots and photos too, and DeepSeek V4.1 Flash handles images.
  model: DEEPSEEK_MODEL_ID,
});
