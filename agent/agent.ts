import { defineAgent, defineDynamic } from "eve";

// GLM-5.3 is text-only, and once an image is in the history every later call resends it,
// so sessions that hold an image switch to GLM-5.3-Flash, the vision model Token Pass offers.
export default defineAgent({
  model: defineDynamic(async (ctx) => {
    const isImage = (part: { type: string; mediaType?: string }) =>
      part.type === "image" || (part.type === "file" && !!part.mediaType?.startsWith("image/"));
    const hasImage = (await ctx.messages()).some((message) => {
      if (message.role === "user" && Array.isArray(message.content)) return message.content.some(isImage);
      if (message.role === "tool") {
        return message.content.some(
          (part) =>
            part.type === "tool-result" && part.output.type === "content" && part.output.value.some(isImage),
        );
      }
      return false;
    });
    return hasImage ? "zai/glm-5.3-flash" : "zai/glm-5.3";
  }),
});
