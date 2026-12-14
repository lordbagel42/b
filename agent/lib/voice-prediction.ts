import { streamText } from "ai";

import { FALLBACK_MODEL_ID } from "./model-fallback.js";

type Exchange = { role: "user" | "assistant"; content: string };

/** Differs only in case or punctuation, so the prepared audio says the same words. */
export function soundsSame(a: string, b: string) {
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N} ]/gu, "")
      .replace(/\s+/g, " ")
      .trim();
  return words(a) === words(b);
}

// No Eve session, tools or writes. Only the confirmed agent can decide what to say.
export async function predictSentence(question: string, recent: Exchange[], signal: AbortSignal) {
  const result = streamText({
    model: FALLBACK_MODEL_ID,
    reasoning: "none",
    system:
      "You are a terse voice assistant. Reply with only the first sentence you would say aloud, as a short natural phrase " +
      'with an article where natural ("The Seine.", "Paris.", "Sixty."). Spell numbers as words. ' +
      "If answering needs tools, the user's data, or actions, reply SKIP.",
    messages: [...recent.map((m) => ({ ...m, content: m.content.slice(-400) })), { role: "user", content: question }],
    maxOutputTokens: 48,
    maxRetries: 0,
    abortSignal: signal,
    onError: () => {},
  });
  let text = "";
  for await (const delta of result.textStream) {
    text += delta;
    if (/^skip\b/i.test(text.trim())) return;
    // Fish can start on the punctuation token, before the gateway closes the stream.
    if (/[.!?]$/.test(text.trim())) return text.trim();
  }
  return text.trim();
}
