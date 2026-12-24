import type { Prisma } from "@prisma/client";

import { guardBlobKey } from "@/lib/blobUrl";
import { isCoverAddress } from "@/lib/coverBlobPath";
import { isLogoAddress } from "@/lib/workspaceLogo";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { deleteBlobsWithTimeout } from "@/server/jobs/pendingBlobDeletion";

/**
 * Deleting a whole workspace, shared by DELETE /api/workspaces/active and
 * DELETE /api/auth/account.
 *
 * Order: ONE transaction takes the locks, runs every check, queues the stored
 * files that must go (PendingBlobDeletion) and deletes the rows. Only after it
 * commits are the files deleted, so a refusal can never come after a file is
 * gone. What the request does not finish stays queued for the hourly drain
 * (src/server/jobs/pendingBlobDeletion.ts).
 */

export const OTHER_OWNER_MESSAGE =
  "This workspace has another owner. Only a workspace with one owner can be deleted.";
/**
 * R77-L: a post waiting out a platform's rate limit or YouTube's daily quota
 * stays in progress up to about a day, so the sentence does not promise minutes.
 * One sentence for both kinds of send: the account route also checks inside its
 * own transaction and answers with this constant.
 */
export const POST_PUBLISHING_MESSAGE =
  "A post is still being sent. If a platform asked us to wait, this can take up to a day. You can delete once it has finished. Activity, in the workspace the post belongs to, shows how it is going.";
export const LAST_WORKSPACE_MESSAGE =
  "This is your only workspace. To leave Vibe Socials, delete your account instead.";
export const WORKSPACE_DELETE_FAILED_MESSAGE =
  "Could not delete this workspace. Nothing was changed. Try again.";

/**
 * Thrown inside a deletion transaction when a check fails, so the
 * transaction rolls back; the route answers 409 with `message`.
 */
export class DeletionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeletionRefusedError";
  }
}

/** Media rows per page while queueing, and files per Blob `del()` after the commit. */
export const BLOB_DELETE_BATCH_SIZE = 100;
/** How long a request spends deleting queued files after its commit. */
export const AFTER_COMMIT_BUDGET_MS = 20_000;

type CountClient = { workspaceMember: Pick<Prisma.TransactionClient["workspaceMember"], "count"> };
type PostJobClient = { postJob: Pick<Prisma.TransactionClient["postJob"], "findFirst"> };

/**
 * Serializes with the leave and demote paths, which take the same key, so
 * owners cannot change between a deletion's checks and its commit.
 */
export async function lockWorkspaceOwners(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  workspaceId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-owners:${workspaceId}`}))`;
}

/**
 * True when a post in any of these workspaces is being published now. Pass a
 * transaction client as `db` to check inside the deletion transaction.
 */
export async function isPostPublishing(
  workspaceIds: string[],
  db: PostJobClient = prisma,
): Promise<boolean> {
  if (workspaceIds.length === 0) {
    return false;
  }
  const job = await db.postJob.findFirst({
    where: { workspaceId: { in: workspaceIds }, status: { in: ["pending", "in_progress"] } },
    select: { id: true },
  });
  return job !== null;
}

/**
 * Whether a person with `memberships` workspaces is in their only one, which
 * they may not delete (they delete their account instead). Also the leave
 * route's rule for a sole owner alone in the workspace, so the two can't drift.
 */
export function isOnlyWorkspace(memberships: number): boolean {
  return memberships <= 1;
}

/**
 * Why `userId` (an owner of `workspaceId`) may not delete it, or null when
 * they may. The route calls it inside its transaction; Settings calls it with
 * the default client to show the same sentence ahead of time.
 */
export async function workspaceDeletionRefusal(
  workspaceId: string,
  userId: string,
  db: CountClient & PostJobClient = prisma,
): Promise<string | null> {
  const otherOwners = await db.workspaceMember.count({
    where: { workspaceId, role: "owner", userId: { not: userId } },
  });
  if (otherOwners > 0) return OTHER_OWNER_MESSAGE;
  if (await isPostPublishing([workspaceId], db)) return POST_PUBLISHING_MESSAGE;
  const memberships = await db.workspaceMember.count({ where: { userId } });
  if (isOnlyWorkspace(memberships)) return LAST_WORKSPACE_MESSAGE;
  return null;
}

export type QueuedFile = { id: string; url: string };

/**
 * Inside the deleting transaction, before the rows go: queues one
 * PendingBlobDeletion per stored file of the live media in `workspaceIds`
 * that no live media item in a SURVIVING workspace uses. Files are compared
 * by guardBlobKey (the key deleteBlobUnlessShared uses, which also does the
 * blob host checks), and a file shared only among the workspaces being
 * deleted is queued once.
 *
 * Before the "used elsewhere" check, every candidate key gets the same
 * advisory lock deleteBlobUnlessShared takes (mediaBlob.ts), so a concurrent
 * deletion of another row that shares the file waits for this commit and then
 * sees this side's rows gone, instead of both seeing each other as live and
 * neither deleting the file. All keys are collected first and locked in one
 * sorted pass, so two deletions sharing files cannot deadlock on each other.
 * One lock statement per distinct file.
 *
 * The workspaces' report logos (Workspace.logoUrl, not media rows) are
 * candidates too, so they are locked, checked and queued the same way.
 */
export async function queueWorkspaceFiles(
  tx: Prisma.TransactionClient,
  workspaceIds: string[],
): Promise<QueuedFile[]> {
  const spellingsByKey = new Map<string, Set<string>>();
  let cursor: string | undefined;

  for (;;) {
    const page = await tx.mediaItem.findMany({
      where: {
        workspaceId: { in: workspaceIds },
        deletedAt: null,
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, storageLocation: true },
      orderBy: { id: "asc" },
      take: BLOB_DELETE_BATCH_SIZE,
    });
    for (const row of page) {
      const key = guardBlobKey(row.storageLocation);
      const spellings = spellingsByKey.get(key) ?? new Set([key]);
      spellings.add(row.storageLocation);
      spellingsByKey.set(key, spellings);
    }
    if (page.length < BLOB_DELETE_BATCH_SIZE) break;
    cursor = page[page.length - 1].id;
  }

  // V1 fix round 1: the posts' video covers (PostJob.coverImageUrl). They have
  // no media row and live under covers/<workspaceId>/, so they go with the
  // workspace; the posts of one series share one file, queued once.
  let coverCursor: string | undefined;
  for (;;) {
    const page = await tx.postJob.findMany({
      where: {
        workspaceId: { in: workspaceIds },
        coverImageUrl: { not: null },
        ...(coverCursor ? { id: { gt: coverCursor } } : {}),
      },
      select: { id: true, coverImageUrl: true },
      orderBy: { id: "asc" },
      take: BLOB_DELETE_BATCH_SIZE,
    });
    for (const row of page) {
      if (!row.coverImageUrl) continue;
      const key = guardBlobKey(row.coverImageUrl);
      const spellings = spellingsByKey.get(key) ?? new Set([key]);
      spellings.add(row.coverImageUrl);
      spellingsByKey.set(key, spellings);
    }
    if (page.length < BLOB_DELETE_BATCH_SIZE) break;
    coverCursor = page[page.length - 1].id;
  }

  // The rows are locked as POST/DELETE /api/workspaces/logo lock them (FOR
  // UPDATE), every row and not only those with a logo: an upload waits for
  // this commit and then finds its workspace gone, instead of saving a logo
  // after this read that nothing would queue. Sorted, so two deletions that
  // share workspaces take the locks in one order.
  const logos = await tx.$queryRaw<{ logoUrl: string | null }[]>`
    SELECT "logoUrl" FROM "Workspace" WHERE "id" = ANY(${workspaceIds}) ORDER BY "id" FOR UPDATE`;
  for (const { logoUrl } of logos) {
    if (!logoUrl) continue;
    const key = guardBlobKey(logoUrl);
    const spellings = spellingsByKey.get(key) ?? new Set([key]);
    spellings.add(logoUrl);
    spellingsByKey.set(key, spellings);
  }

  const keys = [...spellingsByKey.keys()].sort();
  if (keys.length === 0) {
    return [];
  }
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }

  const toQueue: string[] = [];
  for (let start = 0; start < keys.length; start += BLOB_DELETE_BATCH_SIZE) {
    const chunk = keys.slice(start, start + BLOB_DELETE_BATCH_SIZE);
    const allSpellings = [...new Set(chunk.flatMap((key) => [...(spellingsByKey.get(key) ?? [])]))];
    const elsewhere = await tx.mediaItem.findMany({
      where: {
        storageLocation: { in: allSpellings },
        deletedAt: null,
        workspaceId: { notIn: workspaceIds },
      },
      select: { storageLocation: true },
    });
    const usedElsewhere = new Set(elsewhere.map((row) => row.storageLocation));
    // A surviving workspace's live logo has no media row of its own, so a
    // media row here that points at one must not get it deleted. Logos live
    // only under logos/ (lib/workspaceLogo.ts), so other files cost no query.
    const logoSpellings = allSpellings.filter((value) => isLogoAddress(value));
    if (logoSpellings.length > 0) {
      const liveLogos = await tx.workspace.findMany({
        where: { logoUrl: { in: logoSpellings }, id: { notIn: workspaceIds } },
        select: { logoUrl: true },
      });
      for (const { logoUrl } of liveLogos) if (logoUrl) usedElsewhere.add(logoUrl);
    }
    // Likewise a surviving workspace's video cover (PostJob.coverImageUrl): a
    // media row here that points at one (refused as media since 2026-12-23, but
    // a row may predate that) must not get it deleted. Covers live only under
    // covers/ (lib/coverBlobPath.ts), so other files cost no query.
    const coverSpellings = allSpellings.filter((value) => isCoverAddress(value));
    if (coverSpellings.length > 0) {
      const liveCovers = await tx.postJob.findMany({
        where: { coverImageUrl: { in: coverSpellings }, workspaceId: { notIn: workspaceIds } },
        select: { coverImageUrl: true },
      });
      for (const { coverImageUrl } of liveCovers) if (coverImageUrl) usedElsewhere.add(coverImageUrl);
    }
    for (const key of chunk) {
      if (![...(spellingsByKey.get(key) ?? [])].some((value) => usedElsewhere.has(value))) {
        toQueue.push(key);
      }
    }
  }

  if (toQueue.length === 0) {
    return [];
  }
  return tx.pendingBlobDeletion.createManyAndReturn({
    data: toQueue.map((url) => ({ url })),
    select: { id: true, url: true },
  });
}

/**
 * Deletes the stored files after the transaction committed. Batches of
 * BLOB_DELETE_BATCH_SIZE, for at most AFTER_COMMIT_BUDGET_MS in total; each
 * deleted batch has its queue rows removed. A failed batch, a batch not
 * reached, or a queue row that could not be removed stays queued for the
 * hourly drain. Never throws: the data is already gone, so the request
 * succeeds either way.
 */
export async function deleteQueuedFiles(
  files: QueuedFile[],
  opts: { now?: () => number } = {},
): Promise<{ deleted: number; left: number }> {
  const now = opts.now ?? Date.now;
  const deadline = now() + AFTER_COMMIT_BUDGET_MS;
  let deleted = 0;

  for (let start = 0; start < files.length; start += BLOB_DELETE_BATCH_SIZE) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const batch = files.slice(start, start + BLOB_DELETE_BATCH_SIZE);
    try {
      await deleteBlobsWithTimeout(
        batch.map((file) => file.url),
        remaining,
      );
      await prisma.pendingBlobDeletion.deleteMany({ where: { id: { in: batch.map((file) => file.id) } } });
      deleted += batch.length;
    } catch (error) {
      logger.warn("[deleteWorkspace] Stored files left queued for the hourly drain", {
        count: batch.length,
        error,
      });
    }
  }

  return { deleted, left: files.length - deleted };
}

/**
 * Deletes the Workspace rows. Members, invites, connections, pending
 * connections, media, posts (with their results) and metrics cascade.
 *
 * R109-C: admin action records only lose their link (onDelete: SetNull) and
 * hold the workspace's name, a pause reason and old Stripe ids, so they are
 * deleted first. Every record is written with its workspace (record() in
 * server/admin/actions.ts, on a locked existing row), so one with none is left
 * from a deletion before this rule; those go here too (an indexed lookup that
 * finds none after the first deletion), with no scheduled job of their own.
 */
export async function deleteWorkspaceRows(
  tx: {
    workspace: Pick<Prisma.TransactionClient["workspace"], "deleteMany">;
    adminAction: Pick<Prisma.TransactionClient["adminAction"], "deleteMany">;
  },
  workspaceIds: string[],
): Promise<void> {
  await tx.adminAction.deleteMany({
    where: { OR: [{ workspaceId: { in: workspaceIds } }, { workspaceId: null }] },
  });
  await tx.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
}
