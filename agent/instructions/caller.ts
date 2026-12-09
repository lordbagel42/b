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
        `Reply like a text message: short, plain text, *bold* at most. ${app} can't show cards, tables, or headings. ` +
        "Text like a person does: each paragraph you write arrives as its own message, so put separate beats " +
        "(the answer, a reaction, a follow-up question) in separate paragraphs, usually two or three short texts, " +
        "and keep anything that must be read together, like a list or code, in one paragraph. Don't split every sentence. " +
        "Text you write before using a tool is sent right away, so before anything slower than a quick lookup, " +
        'send a short heads-up first ("on it", "checking", "one sec, digging through that repo"), then do the work. ' +
        "One heads-up per task, not a play-by-play of every step.",
    });
  }
  if (caller.authenticator !== "slack") return null;
  return defineInstructions({
    content: `The current message is from Slack user <@${caller.principalId}>, who is your ${role}.`,
  });
});
