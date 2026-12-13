// How old the card a button sits on is. Slack sends the tapped message's own ts on every
// block_actions payload (payload.message.ts, eve calls it action.messageTs), not the click time, so
// a button's age is its card's age. A card older than this takes no clicks: the turn it would start
// answers a question from a conversation that has moved on. Same half hour as a page.
export const STALE_CARD_MS = 30 * 60 * 1000;

/** Epoch milliseconds a Slack ts means ("1796973139.817189"), or null when it isn't one. */
export function tsToMs(ts: string | undefined | null): number | null {
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** Milliseconds since the message with this ts was posted, or null when the ts can't be read. */
export function cardAgeMs(ts: string | undefined | null, now = Date.now()): number | null {
  const at = tsToMs(ts);
  return at === null ? null : now - at;
}

/** True when a click on this message is too late to act on. An unreadable ts is never stale. */
export function staleCard(ts: string | undefined | null, now = Date.now()): boolean {
  const age = cardAgeMs(ts, now);
  return age !== null && age > STALE_CARD_MS;
}

export const STALE_CARD_NOTE =
  "That button is from a card more than 30 minutes old, so nothing happened. Ask me again when you want a fresh one.";
