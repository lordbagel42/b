import { generateText } from "ai";
import { DEEPSEEK_MODEL_ID } from "../models/models.js";

// Only standalone conversation. The full agent owns follow-ups, personal context,
// changing facts and anything that might request an action.
export function phoneChat(text: string) {
  if (text.length > 100) return false;
  const words = text
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[, ]+/g, " ")
    .replace(/[?.!]+$/, "");
  const line = words.replace(/^(?:(?:ok|okay|oh|wow|yeah|hey b|hey bee) )+/, "");
  if (
    /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|how are you(?: doing)?|hows it going|can you hear me|are you there)(?: b| bee)?$/.test(
      line,
    ) ||
    /^(?:thats|that was|that is|youre|you are) (?:(?:so|really|pretty|quite|very|super) )?(?:fast|quick|cool|nice|awesome|great|impressive|funny|amazing|neat|better)$/.test(
      line,
    )
  )
    return true;
  if (/\b(?:i|me|my|mine|our|your|you|it|its|this|that|these|those|here|now|today|latest|current|and|or|then|also)\b/.test(line))
    return false;
  return (
    /^(?:what is|whats) \d+ (?:plus|minus|times|divided by) \d+$/.test(line) ||
    /^(?:what is|whats) (?:a|an|the (?:capital|currency|meaning|definition) of) [a-z]+(?: [a-z]+){0,2}$/.test(line) ||
    /^how does (?:a|an) [a-z]+(?: [a-z]+){0,2} work$/.test(line)
  );
}

// This is a complete answer, unlike the first-sentence prediction for ordinary turns.
export async function chatReply(text: string, signal?: AbortSignal) {
  const result = await generateText({
    model: DEEPSEEK_MODEL_ID,
    reasoning: "none",
    system:
      "You're b, pronounced bee, on the phone. Answer in one short, natural spoken sentence. React to a compliment in a few words. No follow-up questions. Say SKIP for actions or if you need context, tools or current information.",
    prompt: text,
    maxOutputTokens: 48,
    maxRetries: 0,
    abortSignal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(1200)]),
  });
  const reply = result.text.trim();
  if (result.finishReason === "stop" && reply && reply.length <= 120 && !/\bskip\b|[\n<>]/i.test(reply)) return reply;
}
