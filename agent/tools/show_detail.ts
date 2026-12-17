import { defineDynamic, defineTool } from "eve/tools";
import { detail } from "../lib/pages/live-display.js";

const showDetail = defineTool({
  description:
    "Show supporting information over the current display as you answer a question. Include an HTTPS image and labeled highlights only when you know the image and locations. Call again with the same title and image to move the highlights and update the explanation in place. Anyone with the link can see it.",
  inputSchema: detail,
  availableInSubagents: false,
  async execute(input, ctx) {
    const { showDisplayDetail } = await import("../lib/pages/pages.js");
    return (await showDisplayDetail(ctx.session.id, input)) ? { shown: true } : { error: "No active call page. Answer aloud instead." };
  },
});

export default defineDynamic((ctx) => {
  const a = ctx.session.auth.current?.attributes;
  return a?.role === "owner" && a.via === "voice" && a.device === "phone" ? showDetail : null;
});
