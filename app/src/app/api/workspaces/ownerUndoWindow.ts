import type { Prisma } from "@prisma/client";

import { undoLockedSentence, type UndoLockKind } from "@/lib/displayDate";
import { accountUndoWindowUntil } from "@/server/auth/undoWindow";

/**
 * Red team follow-up 2026-12-24: while the previous address can undo a
 * person's email change (server/auth/undoWindow.ts), no workspace they are in
 * can be deleted, and as an owner they can't step down or leave. Otherwise a
 * hijacker who changed an owner's email could make a second account an owner
 * and erase the workspace before the real owner undoes the change.
 *
 * Another owner may still demote or remove them, or a hijacker would keep
 * owner access for the 72 hours while the good owners could not act. So one
 * path stays open, and is accepted: a second account made an owner can demote
 * the first, remove it and then delete the workspace.
 *
 * Read under the ws-owners lock at the write. A sentence about someone else
 * says only that someone changed their email address recently.
 */
type Db = Pick<Prisma.TransactionClient, "workspaceMember" | "emailChangeRequest">;

/** The 409's body: `undoLock` and `until` let the page write the date in the viewer's time zone. */
export type OwnerUndoLock = { error: string; undoLock: UndoLockKind; until: string };

const lockOf = (undoLock: UndoLockKind, until: Date): OwnerUndoLock => ({
  error: undoLockedSentence(undoLock, until),
  undoLock,
  until: until.toISOString(),
});

/** Null when nobody in the workspace, whatever their role, is in the window; with several, the last to end counts. */
export async function workspaceDeleteLock(
  db: Db,
  { workspaceId, callerId, now }: { workspaceId: string; callerId: string; now: Date },
): Promise<OwnerUndoLock | null> {
  const members = await db.workspaceMember.findMany({ where: { workspaceId }, select: { userId: true } });
  let last: { userId: string; until: Date } | null = null;
  for (const { userId } of members) {
    const until = await accountUndoWindowUntil(db, userId, now);
    if (until && (!last || until > last.until)) last = { userId, until };
  }
  return last && lockOf(last.userId === callerId ? "delete_own" : "delete_other", last.until);
}

/** For an owner stepping down or leaving on their own: null when they are not in the window. */
export async function ownerStaysLock(
  db: Db,
  { ownerId, action, now }: { ownerId: string; action: "step_down" | "leave"; now: Date },
): Promise<OwnerUndoLock | null> {
  const until = await accountUndoWindowUntil(db, ownerId, now);
  return until && lockOf(action, until);
}
