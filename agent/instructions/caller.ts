import { defineDynamic, defineInstructions } from "eve/instructions";

// Tells b who it is talking to right now, from the channel's trusted auth.
export default defineDynamic((ctx) => {
  const caller = ctx.session.auth.current;
  if (caller?.authenticator !== "slack" && caller?.authenticator !== "whatsapp") return null;
  const role = caller.attributes.role === "owner" ? "owner" : "guest";
  if (caller.authenticator === "whatsapp") {
    return defineInstructions({
      content:
        `The current message is a WhatsApp text from ${caller.principalId}, who is your ${role}. ` +
        "Reply like a text message: short, plain text, *bold* at most. WhatsApp can't show cards, tables, or headings.",
    });
  }
  return defineInstructions({
    content: `The current message is from Slack user <@${caller.principalId}>, who is your ${role}.`,
  });
});
