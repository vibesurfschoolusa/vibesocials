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
  /** Who sent it: the upload link and the name typed there, or the member. Only to tell uploads apart. */
  sender: string;
}

/** The columns {@link toPoolFile} reads. */
export const POOL_FILE_SELECT = {
  id: true,
  userId: true,
  mimeType: true,
  storageLocation: true,
  sizeBytes: true,
  createdAt: true,
  metadata: true,
  videoFrames: { select: { durationSec: true } },
} satisfies Prisma.MediaItemSelect;

export function toPoolFile(row: Prisma.MediaItemGetPayload<{ select: typeof POOL_FILE_SELECT }>): PoolFile {
  return {
    id: row.id,
    mimeType: row.mimeType,
    storageLocation: row.storageLocation,
    sizeBytes: row.sizeBytes,
    kind: row.mimeType.startsWith("video/") ? "video" : "photo",
    durationSec: row.videoFrames?.durationSec ?? null,
    createdAt: row.createdAt,
    sender: senderOf(row),
  };
}

/** Files sent through a link are all stored under its owner, so the link and the typed name tell senders apart. */
function senderOf(row: { userId: string; metadata: Prisma.JsonValue }): string {
  const { metadata } = row;
  if (typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) && metadata.source === "upload_link") {
    return JSON.stringify(["link", metadata.linkId ?? null, metadata.senderName ?? null]);
  }
  return JSON.stringify(["member", row.userId]);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows read before the platform rule narrows them to AUTO_FILL_MAX_CANDIDATES. */
const POOL_READ_LIMIT = 300;

/** Whether a file can go to at least one platform the run may use. */
export type TakesFile = (file: PoolFile) => boolean;

const unusedRecent = (workspaceId: string, now: Date) => ({
  workspaceId,
  deletedAt: null,
  lastUsedAt: null,
  autoFillSkippedAt: null,
  // A picture the app made is not a photo of the business, and cancelling its
  // post must not have it posted again.
  pictureWords: null,
  createdAt: { gte: new Date(now.getTime() - AUTO_FILL_POOL_DAYS * DAY_MS) },
});

/** With approval required, the files auto-fill may use: an owner's, or sent through an upload link. */
async function approvalFilter(
  workspaceId: string,
  db: Pick<Prisma.TransactionClient, "workspace"> = prisma,
): Promise<Prisma.MediaItemWhereInput | null> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { requireApproval: true, members: { where: { role: "owner" }, select: { userId: true } } },
  });
  if (!workspace?.requireApproval) return null;
  return {
    OR: [
      { userId: { in: workspace.members.map((member) => member.userId) } },
      { metadata: { path: ["source"], equals: "upload_link" } },
    ],
  };
}

/**
 * Review 27 Dec 2026: deleting an account hands its files to an owner, and with
 * approval required a member's unreviewed file then looked like an owner's own,
 * so auto-fill could post it. Marked here, before the handover, as the owner's
 * "leave out" is, so Media shows it with Undo. An owner's own files, and ones
 * sent through an upload link, stay in.
 */
export async function leaveOutUnapprovedFiles(
  tx: Pick<Prisma.TransactionClient, "workspace" | "mediaItem">,
  args: { workspaceId: string; userId: string; now: Date },
): Promise<void> {
  const allowed = await approvalFilter(args.workspaceId, tx);
  if (!allowed) return;
  const theirs = { ...unusedRecent(args.workspaceId, args.now), userId: args.userId };
  // By id: a NOT on the metadata would drop the rows that have none.
  const keep = await tx.mediaItem.findMany({ where: { AND: [allowed], ...theirs }, select: { id: true } });
  await tx.mediaItem.updateMany({
    where: { ...theirs, id: { notIn: keep.map((file) => file.id) } },
    data: { autoFillSkippedAt: args.now },
  });
}

/**
 * The files auto-fill may book: added in the last 60 days, never used in a
 * post, not marked "not for auto-fill", newest 30. A video counts only once
 * its frames are stored, because the AI needs them to rank and caption it.
 * The frames JSON can be about 1 MB per video, so it is never selected here;
 * only the run reads it (loadFirstFrames). GIFs are left out: the AI reads no
 * animated ones, and one would refuse the whole pick (red team 2026-12-24).
 *
 * Red team 2026-12-24: when the workspace requires approval, a member's own
 * post waits for an owner (lib/approval.ts), so a file a member uploaded is
 * left out here too. Owner uploads stay, and so do files sent through an
 * upload link: the owner made the link for auto-fill to post from.
 *
 * Review 2026-12-25: `takes` leaves out the files no usable platform accepts
 * before the 30 are cut, so photos can't take the posting times (or the 30
 * places) of a workspace that only fills YouTube.
 */
export async function loadAutoFillPool(workspaceId: string, now: Date, takes: TakesFile = () => true): Promise<PoolFile[]> {
  return (await readPool(workspaceId, now)).filter(takes).slice(0, AUTO_FILL_MAX_CANDIDATES);
}

async function readPool(workspaceId: string, now: Date): Promise<PoolFile[]> {
  const ownersOnly = await approvalFilter(workspaceId);
  const rows = await prisma.mediaItem.findMany({
    where: {
      ...(ownersOnly ? { AND: [ownersOnly] } : {}),
      ...unusedRecent(workspaceId, now),
      OR: [
        { mimeType: { startsWith: "image/", not: "image/gif" } },
        {
          mimeType: { startsWith: "video/" },
          videoFrames: { is: { frames: { not: Prisma.DbNull } } },
        },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: POOL_READ_LIMIT,
    select: POOL_FILE_SELECT,
  });
  return rows.map(toPoolFile);
}

/** Unused recent files auto-fill passed over, by reason, for the run's email. */
export interface LeftOutFiles {
  /** Videos with no stored stills, so the AI can't see them. */
  videosWithoutStills: number;
  /** Members' files while posts need an owner's approval. */
  needApproval: number;
  /** Files no usable ticked platform takes. */
  noPlatform: number;
}

/**
 * Review 2026-12-25: an owner whose new files were all passed over was told
 * that none came in. The members' files are a difference of two counts: a NOT
 * on the metadata would drop the rows that have none.
 */
export async function countLeftOutFiles(workspaceId: string, now: Date, takes: TakesFile): Promise<LeftOutFiles> {
  const ownersOnly = await approvalFilter(workspaceId);
  const and = ownersOnly ? { AND: [ownersOnly] } : {};
  const unused = unusedRecent(workspaceId, now);
  const photoOrVideo: Prisma.MediaItemWhereInput[] = [
    { mimeType: { startsWith: "image/", not: "image/gif" } },
    { mimeType: { startsWith: "video/" } },
  ];
  const [videosWithoutStills, all, allowed, pool] = await Promise.all([
    prisma.mediaItem.count({
      where: {
        ...and,
        ...unused,
        mimeType: { startsWith: "video/" },
        OR: [{ videoFrames: { is: null } }, { videoFrames: { is: { frames: { equals: Prisma.DbNull } } } }],
      },
    }),
    ownersOnly ? prisma.mediaItem.count({ where: { ...unused, OR: photoOrVideo } }) : 0,
    ownersOnly ? prisma.mediaItem.count({ where: { ...and, ...unused, OR: photoOrVideo } }) : 0,
    readPool(workspaceId, now),
  ]);
  return {
    videosWithoutStills,
    needApproval: Math.max(0, all - allowed),
    noPlatform: pool.filter((file) => !takes(file)).length,
  };
}

/**
 * Red team follow-up 2026-12-24: the unused GIFs the pool leaves out, for the
 * email of a run that found nothing else.
 */
export async function countUnusedGifs(workspaceId: string, now: Date): Promise<number> {
  return prisma.mediaItem.count({
    where: { ...unusedRecent(workspaceId, now), mimeType: "image/gif" },
  });
}

/**
 * The stored frames of each given video, all of them: the pick (R18) and the
 * caption writer both show every one, so one loader serves both. A file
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
