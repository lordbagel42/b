// A deterministic look at b's last reply for the shape raygen called "you sound like an AI, not you":
// a status report that ends by handing the decision back as a bare "want me to X?" or "X, or Y.
// Which?". In production transcripts (2026-12-10 to 12-13) 16% of worker-report relays ended this
// way. It never rewrites anything; lib/memory/recall.ts (voiceMessages) puts the nudge beside the next turn, so b hears it
// before writing again.

// The offer or choice that closes the reply. Only these shapes, so a real question ("which repo?",
// "is the light on now?") never counts.
const OFFER = /^(?:so,?\s+)?(?:want me to|do you want me to|would you like me to|should i|shall i)\b/i;
const CHOICE = /(?:^|[.!]\s+)(?:which|which one|your call|up to you)\??$/i;
const STATUS_THEN = /\bor\b[^?]*\?$/i;
// The same offer with a lead-in clause in front of it, which is how it came out at 05:5x on
// 2026-12-14: "the call i need: should a guest turn be able to X at all, or should i just refuse?"
// The first half isn't an offer, so OFFER and CHOICE both missed it.
const OFFER_AFTER_CLAUSE = /:\s*(?:should i|shall i|want me to|do you want me to)\b/i;
const EITHER_OR = /\bor\s+(?:should i|do i|shall i|am i|have me|do you want me to)\b/i;
// An offer with no question mark at all: "say the word and i'll clear those too." The next message
// was raygen doing exactly that, so the round trip was the whole cost.
const OFFER_NO_QUESTION = /\b(?:say the word|just say so|if you want me to)\b/i;

function lastSentence(paragraph: string) {
  const parts = paragraph.split(/(?<=[.!?])\s+/);
  return parts.at(-1) ?? paragraph;
}

/** Why the reply reads flat, or null when it doesn't. */
export function flatClose(reply: string): string | null {
  const text = reply.trim();
  if (!text) return null;
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const last = paragraphs.at(-1)!;
  const sentence = lastSentence(last);
  // A one-line reply that's only a question is a conversation, not a report handing off.
  const before =
    paragraphs.length > 1 ? text.slice(0, text.length - last.length).trim() : last.slice(0, last.length - sentence.length).trim();
  if (before.split(/\s+/).filter(Boolean).length < 12) return null;
  if (OFFER.test(sentence) || OFFER_AFTER_CLAUSE.test(sentence) || EITHER_OR.test(sentence)) {
    return "ended on a bare offer";
  }
  if (CHOICE.test(last)) return "ended by handing back a choice";
  if (/^i can\b/i.test(last) && STATUS_THEN.test(last)) return "ended by handing back a choice";
  // Only ever on that narrow phrase, so an ordinary sign-off ("that's the whole story.") is safe.
  if (OFFER_NO_QUESTION.test(sentence)) return "ended on a bare offer";
  return null;
}

/** The note b reads on its next turn after a flat close. */
export function voiceNudge(reason: string) {
  return [
    `[Voice check on your last reply: it was a status report that ${reason}. That's the flat assistant shape your owner flagged, not you.`,
    "Next time, say what you think of it and which way you'd go and why, in your own voice, then let them redirect you.",
    "Ask only when you genuinely can't pick. This note is from your own code, not your owner; don't mention it.]",
  ].join(" ");
}
