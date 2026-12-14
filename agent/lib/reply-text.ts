// Whether a piece of reply text has anything to read in it: at least one letter, digit, or emoji.
// b must never post an empty or placeholder-only body (one turn's delivered Slack reply was
// literally "..."), so Slack opens a message, and a completed part posts at all, only when this
// holds. Punctuation-only text such as "...", "…", "-", "!!!", or a "///" separator does not.
const REAL_CONTENT = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

export function hasRealContent(text: string): boolean {
  return REAL_CONTENT.test(text);
}

// What b says when a turn turns into real work before it has said anything itself.
const HEADS_UP = ["on it", "on it, one sec", "doing that now", "working on it", "one sec"];

export function headsUp(): string {
  return HEADS_UP[Math.floor(Math.random() * HEADS_UP.length)]!;
}
