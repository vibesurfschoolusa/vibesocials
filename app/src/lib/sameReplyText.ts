/**
 * Two reply texts are "the same reply" when they differ only in how they are
 * spaced or encoded: Google may store a reply with other line endings, runs of
 * spaces or Unicode form than were sent (unconfirmed against the live API, so
 * the comparison does not depend on it). Without this a person's own lost
 * reply could come back as "someone else replied". Compared only; the text
 * that is posted is never changed here.
 */
export function sameTextKey(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}
