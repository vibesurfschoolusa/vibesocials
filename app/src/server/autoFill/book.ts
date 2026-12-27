import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { googleLocationMissing } from "@/lib/googleLocation";
import { logger } from "@/lib/logger";
import { platformFilesReason, platformSizeReason } from "@/lib/platformLimits";
import { PLATFORM_ORDER } from "@/lib/platforms";
import type { YouTubePrivacy } from "@/lib/youtubePrivacy";
import { MediaItemUnavailableError, createPostJobForExistingMedia } from "@/server/jobs/posting";
import { checkDailyPostLimit } from "@/server/usage/workspaceUsage";

import type { PoolFile } from "./pool";

export interface BookItem {
  /** One file, or the photos of one post, best first. */
  files: PoolFile[];
  caption: string;
  at: Date;
}

/**
 * The platforms one post's files can go to: the owner's ticked ones the workspace
 * has a working connection for, in the app's display order, minus any that would
 * refuse a file. TikTok is never auto-filled: its rules need choices a
 * person makes for each post.
 */
export function platformsForFiles(
  ticked: readonly Platform[],
  usable: ReadonlySet<Platform>,
  files: readonly Pick<PoolFile, "mimeType" | "sizeBytes" | "durationSec">[],
): Platform[] {
  return PLATFORM_ORDER.filter((platform) => {
    if (platform === "tiktok" || !ticked.includes(platform) || !usable.has(platform)) return false;
    if (platformFilesReason(platform, files.map((file) => file.mimeType)) !== null) return false;
    return platformSizeReason(platform, files) === null;
  });
}

/** {@link platformsForFiles} for a post of one file. */
export function platformsForFile(
  ticked: readonly Platform[],
  usable: ReadonlySet<Platform>,
  file: Pick<PoolFile, "mimeType" | "sizeBytes" | "durationSec">,
): Platform[] {
  return platformsForFiles(ticked, usable, [file]);
}

/**
 * The ticked platforms auto-fill can post to now: a working connection, not
 * TikTok (see above), and for Google a chosen business location, without which
 * every post to it fails.
 */
export function usableOf(
  connections: readonly { platform: Platform; needsReconnect: boolean; metadata: unknown }[],
): Set<Platform> {
  return new Set(
    connections.flatMap((c) =>
      c.needsReconnect || c.platform === "tiktok" || googleLocationMissing(c) ? [] : [c.platform],
    ),
  );
}

/** {@link usableOf} the workspace's connections for the ticked platforms. */
export async function usableAutoFillPlatforms(workspaceId: string, ticked: readonly Platform[]): Promise<Set<Platform>> {
  const connections = await prisma.socialConnection.findMany({
    where: { workspaceId, platform: { in: [...ticked] } },
    select: { platform: true, needsReconnect: true, metadata: true },
  });
  return usableOf(connections);
}

/**
 * Books each chosen post as an ordinary scheduled post, one at a time and in
 * time order, so each daily-limit check sees the run's earlier bookings. A post
 * that cannot go out is skipped and logged (ids only); the rest still book. In a
 * post with several photos, one that is gone or used since the pick is left out
 * and the others go. Safe to run again for the same run: a post the run already
 * booked is passed over without counting as a skip.
 */
export async function bookAutoFillPosts(args: {
  runId: string;
  workspaceId: string;
  userId: string;
  items: BookItem[];
  ticked: Platform[];
  usable: ReadonlySet<Platform>;
  youtubePrivacy: YouTubePrivacy;
}): Promise<{ booked: number; skipped: number }> {
  const { runId, workspaceId, userId } = args;
  let booked = 0;
  let skipped = 0;
  const skip = (fileId: string, reason: string) => {
    skipped += 1;
    logger.info("auto-fill: file skipped", { runId, workspaceId, mediaItemId: fileId, reason });
  };

  const queue: (BookItem & { secondTry?: true })[] = [...args.items].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (let item = queue.shift(); item; item = queue.shift()) {
    const { files: chosen, caption, at } = item;
    const chosenIds = chosen.map((file) => file.id);
    const already = await prisma.postJob.findFirst({
      where: {
        workspaceId,
        autoFillRunId: runId,
        // Any of its photos: the first may have been deleted since that try.
        OR: [{ mediaItemId: { in: chosenIds } }, { media: { some: { mediaItemId: { in: chosenIds } } } }],
      },
      select: { id: true },
    });
    // A retried step: this run booked the post already.
    if (already) continue;

    // Posting by hand in Create between the pick and now stamps lastUsedAt;
    // booking it again would post one file twice.
    const rows = await prisma.mediaItem.findMany({
      where: { id: { in: chosenIds }, workspaceId, deletedAt: null },
      select: { id: true, lastUsedAt: true },
    });
    const files = chosen.filter((file) => rows.some((row) => row.id === file.id && !row.lastUsedAt));
    if (files.length === 0) {
      skip(chosenIds[0], rows.length === 0 ? "file is gone" : "file already used");
      continue;
    }
    const [file, ...morePhotos] = files;

    const targetPlatforms = platformsForFiles(args.ticked, args.usable, files);
    if (targetPlatforms.length === 0) {
      skip(file.id, "no platform can take this file");
      continue;
    }

    if ((await checkDailyPostLimit({ workspaceId, day: at, mode: "schedule" })) !== null) {
      skip(file.id, "daily post limit reached");
      continue;
    }

    try {
      await createPostJobForExistingMedia({
        userId,
        workspaceId,
        mediaItemId: file.id,
        ...(morePhotos.length > 0 ? { morePhotoIds: morePhotos.map((photo) => photo.id) } : {}),
        baseCaption: caption,
        intent: "scheduled",
        scheduledFor: at,
        targetPlatforms,
        autoFillRunId: runId,
        ...(targetPlatforms.includes("youtube") ? { youtubeMetadata: { privacyStatus: args.youtubePrivacy } } : {}),
      });
      booked += 1;
    } catch (error) {
      if (!(error instanceof MediaItemUnavailableError)) throw error;
      // One photo deleted just now must not cost the others their post.
      if (morePhotos.length > 0 && !item.secondTry) {
        queue.unshift({ ...item, secondTry: true });
        continue;
      }
      skip(file.id, "file is gone");
    }
  }
  return { booked, skipped };
}
