// What the words on a call mean to the voice socket (channels/voice-stream.ts): whether a transcript
// is speech at all, whether it asks for a reply, how long a pause it has earned, and the fixed
// phrases b says. Nothing here touches a connection.

// Only an explicit request to disconnect this line. Never match a fragment of a longer task.
export const HANG_UP =
  /^(?:(?:okay|ok|alright|all right|please|hey b)[,.! ]+)*(?:(?:can|could|would) you )?(?:hang up(?: (?:the|this) call)?|end (?:the|this) call)(?:,? (?:now|please|thanks|then))?[.!?]*$/i;

/** The whole line, or its last sentence ("No, that's all. Can you hang up now?"), asks to hang up, and nothing in it says not to. */
export function asksToHangUp(text: string) {
  const words = text.trim();
  const last = words.split(/(?<=[.!?])\s+/).at(-1) ?? "";
  return (HANG_UP.test(words) || HANG_UP.test(last)) && !/\b(?:don['’]?t|do not|not yet|wait|never)\b/i.test(words);
}

// Drafts may lag the audio. Only a final transcript can trigger a turn.
export function pauseMs(partial: string) {
  const words = partial.trim();
  if (/(?:[,;:]|\b(?:and|or|but|because|if|then|to|the|um|uh|so|actually|turn|switch)\W*)$/i.test(words)) return 1100;
  return /[!?]$/.test(words) || /^(?:yes|no|stop|cancel|never mind)[. ]*$/i.test(words) ? 460 : 700;
}

/** Said before the first tool call, so a slow turn doesn't open with dead air. */
export const FILLER = { phone: "One moment.", speaker: "One sec.", huddle: "One sec." };

/** The cache key of a fixed prompt, and nothing for anything else b says (lib/voice/voice-playback.ts). */
export function promptKey(text: string, rate: number) {
  const phrase = text.trim();
  if (phrase === "Hey." || Object.values(FILLER).includes(phrase)) return `${rate}:${phrase}`;
}

/** Up to and including the end of the first full sentence, so speech starts before the reply is done. */
export const SENTENCE = /^[\s\S]*?(?:[.!?]|[,;:](?<=[\s\S]{37}))(?=\s)/;

/** In a huddle, b answers only what's said to it. Speech-to-text writes the letter as "b", "bee", or "be". */
export const ADDRESSED = /\b(b|bee|hey be)\b/i;

const NOTHING_HEARD = new Set(["", "silence", "music", "no speech", "you", "thank you", "uh", "um"]);

/** A caller saying these is just listening. Given a turn, b restates its last answer, so it says one thing four ways. */
const ACKNOWLEDGED = new Set([
  "mm",
  "mmm",
  "mhm",
  "mm hmm",
  "mmhmm",
  "hmm",
  "uhhuh",
  "uh huh",
  "yeah",
  "yep",
  "yup",
  "yes",
  "ok",
  "okay",
  "k",
  "alright",
  "all right",
  "right",
  "cool",
  "nice",
  "great",
  "perfect",
  "sure",
  "got it",
  "sounds good",
  "thanks",
  "okay thanks",
  "cool thanks",
]);

/** Lower case, with no punctuation and single spaces: what two transcripts are compared by. */
export const plainWords = (transcript: string) =>
  transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** A transcript of a cough, a click, or line noise is not worth a turn. */
export function isSpeech(transcript: string) {
  const plain = plainWords(transcript);
  return plain.length > 0 && !NOTHING_HEARD.has(plain);
}

/** "Mm" or "yeah" after an answer needs no reply; after a question it's the answer. */
export function isJustListening(transcript: string, lastSaid: string) {
  return ACKNOWLEDGED.has(plainWords(transcript)) && !lastSaid.trim().endsWith("?");
}
