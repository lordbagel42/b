import { defineAgent } from "eve";

import { textOrVisionModel } from "./lib/model";

export default defineAgent({
  model: textOrVisionModel,
});
