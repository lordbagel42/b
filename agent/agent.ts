import { defineAgent } from "eve";

export default defineAgent({
  // GLM-5.3-Flash reads images too, so one cheap model covers text and vision.
  model: "zai/glm-5.3-flash",
});
