import type { Prisma } from "@prisma/client";

import { formatDisplayDate } from "@/lib/displayDate";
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

/** Why it is refused, for the 409, and until when. */
export type OwnerUndoLock = { error: string; until: string };

const ownChange = (can: string, until: Date) =>
  `You changed your email recently. You can ${can} after ${formatDisplayDate(until)}, or undo the change from the link sent to your previous address.`;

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
  if (!last) return null;
  return {
    error:
      last.userId === callerId
        ? ownChange("delete this workspace", last.until)
        : `Someone in this workspace changed their email address recently, so it can't be deleted until after ${formatDisplayDate(last.until)}.`,
    until: last.until.toISOString(),
  };
}

/** For an owner stepping down or leaving on their own: null when they are not in the window. */
export async function ownerStaysLock(
  db: Db,
  { ownerId, action, now }: { ownerId: string; action: "step_down" | "leave"; now: Date },
): Promise<OwnerUndoLock | null> {
  const until = await accountUndoWindowUntil(db, ownerId, now);
  if (!until) return null;
  return {
    error: ownChange(action === "leave" ? "leave this workspace" : "become a member", until),
    until: until.toISOString(),
  };
}
