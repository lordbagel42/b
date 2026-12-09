import { defineAgent } from "eve";

import { textOrVisionModel } from "../../lib/model";

// Started only by the on_satellite tool, which picks the machine this helper runs on.
export default defineAgent({
  description: "Works on one of b's Satellites as root.",
  tool: false,
  // Helpers read screenshots and photos too, so they switch to a vision model like b does.
  model: textOrVisionModel,
});
