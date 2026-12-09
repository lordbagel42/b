import { defineDynamic, defineInstructions } from "eve/instructions";

// Tells b who it is talking to right now, from the channel's trusted auth.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (!caller) return null;
  const role = caller.attributes.role === "owner" ? "owner" : "guest";
  if (caller.authenticator === "whatsapp" || caller.authenticator === "imessage") {
    const app = caller.authenticator === "whatsapp" ? "WhatsApp" : "iMessage";
    return defineInstructions({
      content:
        `The current message is ${app === "WhatsApp" ? "a" : "an"} ${app} text from ${caller.principalId}, who is your ${role}. ` +
        `Reply like a text message: short, plain text, *bold* at most. ${app} can't show cards, tables, or headings.`,
    });
  }
  if (caller.authenticator !== "slack") return null;
  return defineInstructions({
    content: `The current message is from Slack user <@${caller.principalId}>, who is your ${role}.`,
  });
});
