/**
 * R6-pages L8: the one way Settings writes a date ("November 21, 2026"), so
 * the account, team and connect-link lines read alike. In the browser it uses
 * the viewer's time zone.
 */
export function formatDisplayDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

/**
 * R6-security M1: why a new email change is refused while the previous
 * address can still undo the last one. Shared so the server's refusal and the
 * form, which writes it again in the viewer's time zone, say the same.
 */
export function emailChangeLockedSentence(until: string | Date): string {
  return `You changed your email recently; you can change it again after ${formatDisplayDate(until)}.`;
}

/**
 * R6 review: why deleting the account waits. Deleting it would leave the
 * undo nothing to put back, so a hijacker could no longer be undone.
 */
export function accountDeleteLockedSentence(until: string | Date): string {
  return `You changed your email recently. You can delete the account after ${formatDisplayDate(until)}, or undo the change from the link sent to your previous address.`;
}

/**
 * R6-security M1: why a confirm link can't move this account to an address
 * another account's undo may still take back. Shared like the one above.
 */
export function addressHeldSentence(until: string | Date): string {
  return `This address was another Vibe Socials account's sign-in email until recently, and that account can take it back until ${formatDisplayDate(until)}, so your email is unchanged. After that, ask for the change again in Settings, Account.`;
}

/**
 * Red team follow-up 2026-12-24: what waits while an email change here can
 * still be undone (app/api/workspaces/ownerUndoWindow.ts). `delete_other`:
 * someone else's change, never saying whose. The Team card writes the sentence
 * again in the viewer's time zone, as Settings, Account does.
 */
const UNDO_LOCKED_SENTENCES = {
  delete_own: (date: string) => ownChangeLocked("delete this workspace", date),
  delete_other: (date: string) =>
    `Someone in this workspace changed their email address recently, so it can't be deleted until after ${date}.`,
  step_down: (date: string) => ownChangeLocked("become a member", date),
  leave: (date: string) => ownChangeLocked("leave this workspace", date),
};

export type UndoLockKind = keyof typeof UNDO_LOCKED_SENTENCES;

function ownChangeLocked(can: string, date: string): string {
  return `You changed your email recently. You can ${can} after ${date}, or undo the change from the link sent to your previous address.`;
}

export function undoLockedSentence(kind: UndoLockKind, until: string | Date): string {
  return UNDO_LOCKED_SENTENCES[kind](formatDisplayDate(until));
}

/** The sentence for a refusal that carries `undoLock` and `until`, or null for any other answer. */
export function undoLockedAnswer(data: unknown): string | null {
  const { undoLock, until } = (data ?? {}) as { undoLock?: unknown; until?: unknown };
  if (typeof undoLock !== "string" || !Object.hasOwn(UNDO_LOCKED_SENTENCES, undoLock)) return null;
  if (typeof until !== "string" || formatDisplayDate(until) === "") return null;
  return undoLockedSentence(undoLock as UndoLockKind, until);
}
