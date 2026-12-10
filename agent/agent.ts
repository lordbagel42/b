import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

// DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come back faster.
const model = "deepseek/deepseek-v4.1-flash";

// Even its default effort spends a few hundred reasoning tokens on a one-line chat reply, so b
// answers without reasoning until the turn shows it needs some: b called `think`, or the turn
// has grown into multi-step tool work. Background workers always reason: nobody waits on them.
export default defineAgent({
  model: defineDynamic(async (ctx) => {
    if (ctx.session.auth.current?.attributes.via === "worker") return { model, reasoning: "provider-default" };
    const messages = await ctx.messages();
    const turn = messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1);
    const toolCalls = turn.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "tool-call").map((part) => part.toolName)
        : [],
    );
    const needsThought = toolCalls.includes("think") || toolCalls.length >= 3;
    return { model, reasoning: needsThought ? "provider-default" : "none" };
  }),
});
