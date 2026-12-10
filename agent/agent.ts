import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

// DeepSeek V4.1 Flash reads images too and reasons far less than GLM-5.3-Flash, so replies come back faster.
const model = "deepseek/deepseek-v4.1-flash";

// The `ultrafast` tool's option: Fireworks Nexus "auto", set up in the AI Gateway as a private model
// behind the virtual model "fireworks", which falls back to DeepSeek V4.1 Flash. Not in the catalog,
// so eve needs its window; every model Nexus routes to has at least 1M tokens.
const fireworks = { model: "vmc/fireworks", modelContextWindowTokens: 1_000_000 };

// Even its default effort spends a few hundred reasoning tokens on a one-line chat reply, so b
// answers without reasoning until the turn shows it needs some: b called `think`, or the turn
// has grown into multi-step tool work. Background workers always reason: nobody waits on them.
export default defineAgent({
  model: defineDynamic(async (ctx) => {
    if (ctx.session.auth.current?.attributes.via === "worker") return { model, reasoning: "provider-default" };
    const messages = await ctx.messages();
    const toolCalls = (from: typeof messages) =>
      from.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "tool-call")
          : [],
      );
    const turn = toolCalls(messages.slice(messages.map((message) => message.role).lastIndexOf("user") + 1));
    const needsThought = turn.some((call) => call.toolName === "think") || turn.length >= 3;
    const switched = toolCalls(messages).filter((call) => call.toolName === "ultrafast").at(-1);
    const ultrafast = (switched?.input as { on?: boolean } | undefined)?.on === true;
    return { ...(ultrafast ? fireworks : { model }), reasoning: needsThought ? "provider-default" : "none" };
  }),
});
