import { cookies } from "next/headers";
import { after, NextResponse } from "next/server";

import { AuthorityGoneError, authorityGoneResponse, ownerAuthorityGone, type AuthorityGone } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import {
  ACTIVE_WORKSPACE_COOKIE,
  provisionPersonalWorkspace,
  requireOwnerContext,
} from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { workspaceNameMatches } from "@/lib/workspaceNameMatch";
import {
  DeletionRefusedError,
  WORKSPACE_DELETE_FAILED_MESSAGE,
  deleteQueuedFiles,
  deleteWorkspaceRows,
  lockWorkspaceOwners,
  queueWorkspaceFiles,
  workspaceDeletionRefusal,
  type QueuedFile,
} from "@/server/account/deleteWorkspace";
import {
  CANCELLED_WORKSPACE_KEPT_MESSAGE,
  CANCELLED_WORKSPACE_KEPT_PREFIX,
  cancelSubscriptionsBeforeDelete,
} from "@/server/billing/cancelOnDelete";
import {
  connectionsBeingRemoved,
  revokeAtPlatform,
  revokesAfterRemoval,
  type RevokeTarget,
} from "@/server/connections/revokeAtPlatform";
import { copyUsageBeforeDeletion } from "@/server/usage/usageLog";

import { workspaceDeleteLock } from "../ownerUndoWindow";

// The transaction is capped at 15 s and the file deletion after it at 20 s
// (AFTER_COMMIT_BUDGET_MS), so this leaves room for both.
export const maxDuration = 60;

const NAME_MIN_LENGTH = 1;
const NAME_MAX_LENGTH = 60;

/**
 * PATCH /api/workspaces/active { name, workspaceId }
 *
 * Owner-only rename of the caller's active workspace (design doc §4). Footer
 * fields (companyWebsite/defaultHashtags) stay on `POST /api/settings` — not
 * handled here.
 */
export async function PATCH(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;
  if (!body) {
    return invalidJsonBodyResponse();
  }
  // F3: the workspace the Team card was rendered for (one cookie for every tab).
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }

  if (typeof body.name !== "string") {
    return NextResponse.json({ error: "Name is required." }, { status: 400 });
  }

  // R23 new-customer L2: runs of spaces collapse, as on create (../route.ts),
  // so the name the delete dialog shows is the name stored.
  const trimmed = collapseSpaces(body.name).trim();
  if (trimmed.length < NAME_MIN_LENGTH || trimmed.length > NAME_MAX_LENGTH) {
    return NextResponse.json(
      { error: `Name must be ${NAME_MIN_LENGTH}-${NAME_MAX_LENGTH} characters.` },
      { status: 400 },
    );
  }

  const updated = await prisma.workspace.update({
    where: { id: context.workspace.id },
    data: { name: trimmed },
    select: { id: true, name: true },
  });

  return NextResponse.json({ id: updated.id, name: updated.name }, { status: 200 });
}

function collapseSpaces(value: string): string {
  return value.replace(/\s+/g, " ");
}

/**
 * DELETE /api/workspaces/active { confirmName, workspaceId }
 *
 * Owner-only deletion of the caller's ACTIVE workspace; the body's
 * workspaceId must be that workspace (F3), so a caller can only ever delete
 * the one they are an owner of, and only from a page rendered for it.
 *
 * One transaction decides and changes everything: under the ws-owners lock it
 * refuses while another owner exists, a post is publishing, or it is the
 * caller's last workspace; otherwise it queues the stored files that must go,
 * deletes the workspace (everything in it cascades) and gives any member left
 * with no workspace a personal one. Only after the commit are the files
 * deleted; what is not done within AFTER_COMMIT_BUDGET_MS stays queued for the
 * hourly drain, and the request succeeds either way.
 *
 * Red team follow-up 2026-12-24: the caller's session and role are read again
 * right before the first plan is cancelled and under the transaction's lock,
 * so a request held open past a reset or demotion deletes nothing.
 */
export async function DELETE(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;
  const workspaceId = context.workspace.id;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/delete",
    limit: 10,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  // F3 (R1 client journey L9): the typed name alone is not enough, as two
  // workspaces can share a name and the active one is a cookie every tab
  // shares; the id the page was rendered for must match too.
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }
  // The dialog's rule (spaces, curly apostrophes, NFC), so its button and this check agree.
  if (typeof body.confirmName !== "string" || !workspaceNameMatches(body.confirmName, context.workspace.name)) {
    return NextResponse.json(
      { error: "Type the workspace name exactly as it is shown to confirm." },
      { status: 400 },
    );
  }

  // Red team follow-up 2026-12-24: as deleting the account (api/auth/account),
  // refused while anyone here can still undo an email change. Asked before
  // Stripe, and again under the transaction's lock.
  const undoLock = await workspaceDeleteLock(prisma, { workspaceId, callerId: context.user.id, now: new Date() });
  if (undoLock) {
    return NextResponse.json(undoLock, { status: 409 });
  }

  // 21b: cancel the plan at Stripe first; a no-op with payments not configured.
  const caller: { gone: AuthorityGone | null } = { gone: null };
  const cancel = await cancelSubscriptionsBeforeDelete([workspaceId], {
    precheck: async () => {
      caller.gone = await ownerAuthorityGone(prisma, context.user, workspaceId);
      return caller.gone ? new AuthorityGoneError(caller.gone).message : workspaceDeletionRefusal(workspaceId, context.user.id);
    },
  });
  if (!cancel.ok) {
    if (caller.gone) return authorityGoneResponse(caller.gone);
    return NextResponse.json({ error: cancel.error }, { status: cancel.status });
  }
  const cancelled = cancel.cancelled > 0;

  let queued: QueuedFile[];
  let revokes: RevokeTarget[];
  try {
    ({ queued, revokes } = await deleteInTransaction(workspaceId, context.user));
  } catch (error) {
    if (error instanceof AuthorityGoneError && !cancelled) return authorityGoneResponse(error.gone);
    if (error instanceof DeletionRefusedError || error instanceof AuthorityGoneError) {
      const message = cancelled ? `${CANCELLED_WORKSPACE_KEPT_PREFIX} ${error.message}` : error.message;
      return NextResponse.json({ error: message }, { status: 409 });
    }
    logger.error("[DELETE /api/workspaces/active] Transaction failed", { workspaceId, error });
    return NextResponse.json(
      { error: cancelled ? CANCELLED_WORKSPACE_KEPT_MESSAGE : WORKSPACE_DELETE_FAILED_MESSAGE },
      { status: 500 },
    );
  }

  // Never throws; what it cannot finish stays queued.
  await deleteQueuedFiles(queued);
  // R100-V: the workspace's connections went with it; best effort, after the answer.
  after(() => revokeAtPlatform(revokes));

  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_WORKSPACE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });

  return NextResponse.json({ deleted: true }, { status: 200 });
}

async function deleteInTransaction(
  workspaceId: string,
  caller: { id: string; sessionVersion: number },
): Promise<{ queued: QueuedFile[]; revokes: RevokeTarget[] }> {
  const userId = caller.id;
  return prisma.$transaction(
    async (tx) => {
      await lockWorkspaceOwners(tx, workspaceId);
      const gone = await ownerAuthorityGone(tx, caller, workspaceId);
      if (gone) throw new AuthorityGoneError(gone);
      const undoLock = await workspaceDeleteLock(tx, { workspaceId, callerId: userId, now: new Date() });
      if (undoLock) throw new DeletionRefusedError(undoLock.error);
      const refusal = await workspaceDeletionRefusal(workspaceId, userId, tx);
      if (refusal) {
        throw new DeletionRefusedError(refusal);
      }

      const others = await tx.workspaceMember.findMany({
        where: { workspaceId, userId: { not: userId } },
        select: { user: { select: { id: true, name: true, email: true } } },
      });

      const queued = await queueWorkspaceFiles(tx, [workspaceId]);
      // R5-security M1: what still counts toward the limits outlives the rows.
      await copyUsageBeforeDeletion(tx, { workspaceIds: [workspaceId], userId, now: new Date() });
      const removing = await connectionsBeingRemoved(tx, { workspaceId: { in: [workspaceId] } });
      await deleteWorkspaceRows(tx, [workspaceId]);
      const revokes = await revokesAfterRemoval(tx, removing);

      // getWorkspaceContext would also self-heal a member with no workspace
      // on their next request; doing it here means they never hit that path.
      // Same per-user advisory lock as that self-heal, so the two cannot both
      // provision one. Locks go in user-id order, so two workspace deletions
      // that share members cannot deadlock on each other's ws-provision locks.
      const byUserId = [...others].sort((a, b) => (a.user.id < b.user.id ? -1 : a.user.id > b.user.id ? 1 : 0));
      for (const { user } of byUserId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-provision:${user.id}`}))`;
        const remaining = await tx.workspaceMember.count({ where: { userId: user.id } });
        if (remaining === 0) {
          await provisionPersonalWorkspace(tx, user);
        }
      }
      return { queued, revokes };
    },
    { timeout: 15_000 },
  );
}

