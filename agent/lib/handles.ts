// One person, one handle. Photon names a WhatsApp sender by their number and an iMessage sender by
// their Apple ID or number, and the same person arrives spelled several ways depending on who typed
// it ("+44 7869 310002", "+447869310002", "447869310002"), so every handle is compared in one
// canonical form instead of string-equal.

/**
 * The canonical form of a WhatsApp or iMessage handle: a phone number as E.164 with its leading +,
 * and an Apple ID or email lowercased. Anything that is neither (a Photon user id such as
 * `pho_usr_...`, which is what the adapter falls back to when a message has no handle) is only
 * trimmed and lowercased, so it still compares equal to itself and to nothing else.
 */
export function normalizeHandle(handle: string): string {
  const trimmed = handle.trim();
  if (!trimmed) return "";
  // An Apple ID or an email address is a name, not a number: case-insensitive, nothing else to do.
  if (trimmed.includes("@")) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, "");
  const other = trimmed.replace(/[\d\s().\-+]/g, "");
  if (other || digits.length < 7 || digits.length > 15) return trimmed.toLowerCase();
  return `+${digits}`;
}
