/**
 * R88-P item 9: does a post's text hold something that looks like a phone
 * number? Google's posts policy says posts with phone numbers it can't verify
 * may be removed, so Create says so in the Google box. Only a note, so a miss
 * or a stray match costs little: it looks for 7 to 15 digits in groups joined
 * by spaces, dots, dashes or brackets, or 10 or more written together, and
 * leaves out what reads as a date (2026-12-04, 12.04.2026).
 */

// Digit groups, each perhaps in brackets, joined by one space, dot or dash,
// with an optional leading "+", not inside a word or a longer number.
const PHONE_RUN = /(?<![\p{L}\p{N}])\+?(?:\(\d+\)|\d+)(?:[ .-]?(?:\(\d+\)|\d+))*(?![\p{L}\p{N}])/gu;
const DATE = /^(?:\d{4}[.-]\d{1,2}[.-]\d{1,2}|\d{1,2}[.-]\d{1,2}[.-]\d{2,4})$/;

export function looksLikePhoneNumber(text: string): boolean {
  for (const [run] of text.matchAll(PHONE_RUN)) {
    if (DATE.test(run)) continue;
    const digits = run.replace(/\D/g, "").length;
    if (digits < 7 || digits > 15) continue;
    const grouped = /[ .()-]/.test(run) || run.startsWith("+");
    if (grouped || digits >= 10) return true;
  }
  return false;
}

/** The note in Create's Google box. */
export const GOOGLE_PHONE_NOTE =
  "Google may remove posts with a phone number in the text. Use the Call now button instead.";
