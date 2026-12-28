import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { POSTED_JOB_FILTER } from "@/server/jobs/mediaRetention";

/**
 * Someone said "not this one" to files weekly auto-fill booked: they cancelled
 * the post, or took a photo out of it. The files stay out of later weeks, and
 * Media shows them with Undo. A picture the app made is passed over: auto-fill
 * never takes one from Media, so there is nothing to leave out or undo.
 *
 * Call it only after that change is stored: it never throws, because a failed
 * mark must not turn a done change into an error. Each file on its own, so a
 * failure on one leaves the others marked and no two files' locks are held at once.
 */
export async function leaveOutOfAutoFill(
  workspaceId: string,
  mediaItemIds: Iterable<string>,
  postJobId: string,
): Promise<void> {
  for (const mediaItemId of mediaItemIds) {
    try {
      await prisma.$transaction(async (tx) => {
        // The lock a new post on this file takes (createPostJobForExistingMedia),
        // so a post made meanwhile is either counted below or stamps after us.
        await tx.$executeRaw`SELECT id FROM "MediaItem" WHERE id = ${mediaItemId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
        await tx.mediaItem.updateMany({
          where: { id: mediaItemId, workspaceId, autoFillSkippedAt: null, pictureWords: null },
          data: { autoFillSkippedAt: new Date() },
        });
        // R20: auto-fill books only files never used, so with no other post on
        // the file, never used is its true state again (the booking and the
        // change stamped it). Undo in Media then brings it back to the pool.
        // "Other post" is the sweep's rule: a cancelled post a person made still
        // counts, so the file keeps its clock instead of restarting from upload.
        const otherPosts = await tx.postJob.count({
          where: { mediaItemId, workspaceId, ...POSTED_JOB_FILTER },
        });
        const otherPhotoUses = await tx.postJobMedia.count({
          where: { mediaItemId, postJob: { workspaceId, ...POSTED_JOB_FILTER } },
        });
        if (otherPosts === 0 && otherPhotoUses === 0) {
          await tx.mediaItem.updateMany({
            where: { id: mediaItemId, workspaceId, pictureWords: null },
            data: { lastUsedAt: null },
          });
        }
      });
    } catch (error) {
      logger.error("[auto-fill] Could not mark the file out of auto-fill", { postJobId, error, workspaceId });
    }
  }
}
