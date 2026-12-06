/**
 * The delete confirmation's one rule, used by the dialog (team-section.tsx)
 * and by DELETE /api/workspaces/active, so the button lights exactly when the
 * server accepts the name.
 *
 * What a phone types differently from what was stored never counts: an
 * iPhone's Smart Punctuation turns ' into a curly one (and a name made on an
 * iPhone is stored curly), a keyboard suggestion adds a trailing space, HTML
 * shows a stored double space as one, and an accented letter may arrive
 * composed or decomposed. Letter case still counts.
 */
function comparable(value: string): string {
  return value.normalize("NFC").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
}

export function workspaceNameMatches(typed: string, stored: string): boolean {
  return comparable(typed) === comparable(stored);
}
