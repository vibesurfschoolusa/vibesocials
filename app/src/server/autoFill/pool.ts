import { Prisma } from "@prisma/client";

import { AUTO_FILL_MAX_CANDIDATES, AUTO_FILL_POOL_DAYS } from "@/lib/autoFill";
import { prisma } from "@/lib/db";
import { parseVideoFrames } from "@/lib/videoFrames";

export interface PoolFile {
  id: string;
  mimeType: string;
  storageLocation: string;
  sizeBytes: number;
  kind: "photo" | "video";
  durationSec: number | null;
  createdAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The files auto-fill may book: added in the last 60 days, never used in a
 * post, not marked "not for auto-fill", newest 30. A video counts only once
 * its frames are stored, because the AI needs them to rank and caption it.
 * The frames JSON can be about 1 MB per video, so it is never selected here;
 * only the run reads it (loadFirstFrames).
 */
export async function loadAutoFillPool(workspaceId: string, now: Date): Promise<PoolFile[]> {
  const rows = await prisma.mediaItem.findMany({
    where: {
      workspaceId,
      deletedAt: null,
      lastUsedAt: null,
      autoFillSkippedAt: null,
      createdAt: { gte: new Date(now.getTime() - AUTO_FILL_POOL_DAYS * DAY_MS) },
      OR: [
        { mimeType: { startsWith: "image/" } },
        {
          mimeType: { startsWith: "video/" },
          videoFrames: { is: { frames: { not: Prisma.DbNull } } },
        },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: AUTO_FILL_MAX_CANDIDATES,
    select: {
      id: true,
      mimeType: true,
      storageLocation: true,
      sizeBytes: true,
      createdAt: true,
      videoFrames: { select: { durationSec: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    mimeType: row.mimeType,
    storageLocation: row.storageLocation,
    sizeBytes: row.sizeBytes,
    kind: row.mimeType.startsWith("video/") ? "video" : "photo",
    durationSec: row.videoFrames?.durationSec ?? null,
    createdAt: row.createdAt,
  }));
}

/**
 * The stored frames of each given video, all of them: the pick shows the first
 * and the caption writer uses every one, so one loader serves both. A file
 * whose stored value does not parse, or has no frame, is left out.
 */
export async function loadFirstFrames(
  mediaItemIds: string[],
  workspaceId: string,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (mediaItemIds.length === 0) return result;
  const rows = await prisma.mediaVideoFrames.findMany({
    where: { workspaceId, mediaItemId: { in: mediaItemIds } },
    select: { mediaItemId: true, frames: true },
  });
  for (const row of rows) {
    const frames = parseVideoFrames(row.frames);
    if (frames !== "invalid" && frames.length > 0) result.set(row.mediaItemId, frames);
  }
  return result;
}
