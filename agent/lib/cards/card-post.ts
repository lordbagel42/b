// Posting a card can fail in ways that should not lose the message: Slack may refuse the card
// blocks outright (invalid_blocks and friends). Callers hand this helper two ways to post, the rich
// card first and its plain text second, and it falls back to the text instead of failing the turn.
// Generic on purpose: it knows nothing about Slack fetching or Block Kit, so it stays easy to test
// with fakes and easy to reuse.

/** What a post attempt hands back: where it landed, or why Slack refused it. */
export type PostResult = { id?: string; ok?: boolean; error?: string } | null | undefined;

const errorText = (value: unknown): string => {
  if (value instanceof Error) return value.message || value.name || "unknown error";
  if (typeof value === "string" && value) return value;
  return "unknown error";
};

const refusalText = (result: PostResult): string => {
  if (result?.error) return result.error;
  return result?.ok === false ? "unknown error" : "no message id returned";
};

const landed = (result: PostResult): string | undefined => (result && result.ok !== false && result.id ? result.id : undefined);

/**
 * Whether a refusal is Slack failing to fetch one of the card's pictures, which a card without
 * pictures can still post past. Matches "downloading image failed [json-pointer:/blocks/2/image_url]".
 */
export const imageRefusal = (refusal: string): boolean => /image/i.test(refusal);

/**
 * Posts the card, and if Slack refuses it (a thrown error, an ok:false result, or a result with no
 * id), logs the refusal and posts the text instead. Returns the landed message id and whether the
 * text fallback was used, or the fallback's error when both posts fail.
 *
 * With `postCardWithoutImages`, an image refusal gets one more try with the pictures gone first:
 * the layout survives and only the picture is lost.
 */
export async function postCardWithFallback(args: {
  postCard: () => Promise<PostResult>;
  postText: (text: string) => Promise<PostResult>;
  text: string;
  log?: (message: string, detail?: unknown) => void;
  /** The same card built with no images. Only tried when the refusal names one. */
  postCardWithoutImages?: () => Promise<PostResult>;
}): Promise<{ ok: true; id: string; fallback: boolean; imagesDropped?: boolean } | { ok: false; error: string }> {
  const log = args.log ?? ((message: string, detail?: unknown) => console.error(message, detail));
  const text = args.text && args.text.trim() ? args.text : "(a card with no text)";

  let refusal: string;
  let detail: unknown;
  try {
    const result = await args.postCard();
    const id = landed(result);
    if (id) return { ok: true, id, fallback: false };
    refusal = refusalText(result);
    detail = result;
  } catch (error) {
    refusal = errorText(error);
    detail = error;
  }

  // One retry without the pictures, so an unfetchable image costs the picture, not the layout.
  if (args.postCardWithoutImages && imageRefusal(refusal)) {
    let retryRefusal: string;
    try {
      const result = await args.postCardWithoutImages();
      const id = landed(result);
      if (id) {
        log(`[card] Slack refused the card (${refusal}), posted it again without its pictures`, { error: refusal });
        return { ok: true, id, fallback: false, imagesDropped: true };
      }
      retryRefusal = refusalText(result);
      detail = result;
    } catch (error) {
      retryRefusal = errorText(error);
      detail = error;
    }
    log(`[card] the card without its pictures was refused too (${retryRefusal})`, { error: retryRefusal, detail });
    refusal = retryRefusal;
  }

  log(`[card] Slack refused the card (${refusal}), posting its text instead`, { error: refusal, detail });

  try {
    const result = await args.postText(text);
    const id = landed(result);
    if (id) return { ok: true, id, fallback: true };
    const error = refusalText(result);
    log(`[card] posting the card text also failed (${error})`, { error, detail: result });
    return { ok: false, error };
  } catch (error) {
    const fallbackError = errorText(error);
    log(`[card] posting the card text also failed (${fallbackError})`, { error: fallbackError, detail: error });
    return { ok: false, error: fallbackError };
  }
}
