import { head } from "@vercel/blob";
import { NextResponse } from "next/server";

import { BLOB_URL_REJECTED_MESSAGE, canonicalBlobUrl } from "@/lib/blobUrl";
import { logoAddressRefusal } from "@/lib/workspaceLogo";
import { coverMediaRefusal } from "@/lib/coverBlobPath";
import { prisma } from "@/lib/db";
import { findOverlongCaption } from "@/lib/captionLimits";
import { captionTooLongResponse, invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { toMediaItemDto } from "@/lib/mediaDto";
import { FILENAME_MAX_LENGTH, readStoredMedia } from "@/lib/mediaInput";
import { decodePostsCursor, encodePostsCursor } from "@/lib/postsDto";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { truncateGraphemesWithinCodePoints } from "@/lib/truncate";
import { getWorkspaceContext } from "@/lib/workspace";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import type { Prisma } from "@prisma/client";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { POSTED_JOB_FILTER, TERMINAL_POST_JOB_STATUSES } from "@/server/jobs/mediaRetention";

/**
 * Library page size: both the default and the maximum `?limit=`. 60 items at
 * ~330 B of DTO each is ~20 KB a page, far under Vercel's 4.5 MB response cap.
 * (Not exported: a Next route module may only export handlers + route config.)
 */
const MEDIA_PAGE_SIZE = 60;

export async function GET(request: Request) {
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  // R32 publishing L1: the page's workspace, so Media and Add many's picker never list another one's files.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (workspaceRefusal) return workspaceRefusal;

  const url = new URL(request.url);

  // 2026-11-01 scale audit (W11): this endpoint returned the WHOLE library
  // with no `take` — 16.7 MB at 50k items, over Vercel's 4.5 MB function
  // response cap, so the media page failed for large workspaces. It now pages
  // by keyset. Validate `limit` and `cursor` BEFORE any DB work so a bad value
  // is a clean 400 with zero queries.
  //
  // `limit`: absent -> the default; digits only otherwise (so "abc", "1.5",
  // "-5" and "" are all rejected); < 1 is rejected; > MEDIA_PAGE_SIZE is
  // clamped down, never an error.
  const limitParam = url.searchParams.get("limit");
  let limit = MEDIA_PAGE_SIZE;
  if (limitParam !== null) {
    const parsed = /^\d+$/.test(limitParam) ? Number(limitParam) : 0;
    if (parsed < 1) {
      return NextResponse.json(
        { error: "limit must be a positive integer", code: "INVALID_LIMIT" },
        { status: 400 },
      );
    }
    limit = Math.min(parsed, MEDIA_PAGE_SIZE);
  }

  // `cursor`: an opaque token from a previous page's `nextCursor`; absent or
  // empty means "first page". It is the same (createdAt, id) keyset token
  // GET /api/posts uses — see encode/decodePostsCursor in lib/postsDto.ts.
  const cursorParam = url.searchParams.get("cursor");
  let cursor: { createdAt: Date; id: string } | null = null;
  if (cursorParam) {
    cursor = decodePostsCursor(cursorParam);
    if (!cursor) {
      return NextResponse.json(
        { error: "Invalid cursor", code: "INVALID_CURSOR" },
        { status: 400 },
      );
    }
  }

  const where: Prisma.MediaItemWhereInput = {
    workspaceId: context.workspace.id,
    deletedAt: null,
  };
  // Keyset predicate for the (createdAt desc, id desc) total order: the page
  // AFTER the cursor (C, I) is every row strictly older in that order —
  // createdAt < C, or the same createdAt with a smaller id. Positional, not
  // row-based: it stays correct even if the cursor's own row was deleted (or
  // new items were uploaded) between pages. ANDed with the scope above.
  if (cursor) {
    where.OR = [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ];
  }

  // Library view: shared by every member of the workspace (design §1 — "use
  // library" isn't restricted to own uploads), excluding soft-deleted media
  // (blob removed / user-deleted). Projects a display-only DTO (drops userId
  // + internal columns; keeps storageLocation for thumbnails). See
  // src/lib/mediaDto.ts. Served by @@index([workspaceId, deletedAt,
  // createdAt, id]) on MediaItem, so a page needs no sort.
  const rows = await prisma.mediaItem.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // Over-fetch ONE row to learn whether an older page exists without a
    // COUNT: if the probe row came back there is more, and it is dropped.
    take: limit + 1,
    select: {
      id: true,
      storageLocation: true,
      originalFilename: true,
      mimeType: true,
      sizeBytes: true,
      baseCaption: true,
      perPlatformOverrides: true,
      createdAt: true,
      lastUsedAt: true,
      // Client upload link (2026-11-10): the DTO reads only the sender's name and note from it.
      metadata: true,
      // Weekly auto-fill: only whether the frames exist, never the frames (up to 1.2 MB a video).
      autoFillSkippedAt: true,
      videoFrames: { select: { captureFailedAt: true, durationSec: true } },
      // R77-L: what the retention sweep reads of the file's posts, so the card
      // counts down only for a file the sweep will remove. Read for the whole
      // page with the rows (a post with several photos uses its later photos
      // through PostJobMedia), never one query per file. Whether any post
      // refers to it at all is read below, for the page's ids.
      postJobs: { where: { status: { notIn: [...TERMINAL_POST_JOB_STATUSES] } }, select: { id: true }, take: 1 },
      postJobMedia: {
        where: { postJob: { status: { notIn: [...TERMINAL_POST_JOB_STATUSES] } } },
        select: { id: true },
        take: 1,
      },
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodePostsCursor(last.createdAt, last.id) : null;

  // R118-S polish b: which of the page's files any post refers to, as its file
  // or as a later photo: two grouped reads of the page's ids on the
  // mediaItemId indexes, as the posts route counts photos. A `_count` in the
  // page query is rendered as a join on an aggregate over the whole table.
  // R20: as the sweep counts them, a cancelled auto-filled post is no post.
  const pageIds = { mediaItemId: { in: page.map((row) => row.id) } };
  const [jobUses, photoUses] =
    page.length > 0
      ? await Promise.all([
          prisma.postJob.groupBy({ by: ["mediaItemId"], where: { ...pageIds, ...POSTED_JOB_FILTER } }),
          prisma.postJobMedia.groupBy({ by: ["mediaItemId"], where: { ...pageIds, postJob: POSTED_JOB_FILTER } }),
        ])
      : [[], []];
  const usedByAPost = new Set<string | null>([...jobUses, ...photoUses].map((use) => use.mediaItemId));

  const items = page.map(({ postJobs, postJobMedia, ...row }) =>
    toMediaItemDto({
      ...row,
      postUse: {
        hasAnyJob: usedByAPost.has(row.id),
        hasNonTerminalJob: postJobs.length > 0 || postJobMedia.length > 0,
      },
    }),
  );
  return NextResponse.json({ items, nextCursor }, { status: 200 });
}

export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return NextResponse.json(
      { error: "Content-Type must be application/json" },
      { status: 400 },
    );
  }
  if (!body) {
    return invalidJsonBodyResponse();
  }

  // 2026-11-02 scale audit (correctness): the active workspace is a cookie every
  // tab shares, so a switch in another tab re-points THIS tab's upload into the
  // new workspace's library. The media library sends the workspace id it was
  // rendered for; refuse on a mismatch, with the same contract as POST
  // /api/posts. Deliberately the FIRST check after the body is read: nothing
  // below may run for a request meant for another workspace. F6 item 5: the id
  // is required, as for every other owner/member write (an absent or empty one
  // is a 400); the media library sends it (buildMediaCreateBody).
  const workspaceRefusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (workspaceRefusal) return workspaceRefusal;

  // Pause (2026-11-10): a paused workspace cannot create or move work. R32
  // security L1: after the page's workspace check, so a page drawn for another
  // workspace is told to reload, never given this workspace's pause or plan.
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  // R73: as many as the upload tokens a user may take (api/upload, 120 per 15
  // minutes): each uploaded file is registered here once.
  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "media/create",
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const rawBlobUrl = typeof body.blobUrl === "string" ? body.blobUrl : "";
  if (!rawBlobUrl.trim()) {
    return NextResponse.json({ error: "blobUrl is required" }, { status: 400 });
  }
  // 2026-11-01 audit (M2): store ONE canonical spelling per file so the
  // shared-blob guard (deleteBlobUnlessShared) can't be bypassed by a variant
  // URL (`?x=1`, upper-case host, ...). `null` = not allowed or not canonical.
  // canonicalBlobUrl trims, so the raw value is passed as sent.
  const blobUrl = canonicalBlobUrl(rawBlobUrl);
  if (!blobUrl) {
    return NextResponse.json({ error: BLOB_URL_REJECTED_MESSAGE }, { status: 400 });
  }
  // A workspace's logo has no media row to protect it (lib/workspaceLogo.ts).
  const logoRefusal = logoAddressRefusal(rawBlobUrl);
  if (logoRefusal) {
    return NextResponse.json({ error: logoRefusal }, { status: 400 });
  }
  // Nor has a video cover (lib/coverBlobPath.ts coverMediaRefusal).
  const coverRefusal = coverMediaRefusal(rawBlobUrl);
  if (coverRefusal) {
    return NextResponse.json({ error: coverRefusal }, { status: 400 });
  }
  // R73: capped as the upload link's route caps it (a name is shown, never needs 3 MB).
  const filename =
    (typeof body.filename === "string" ? truncateGraphemesWithinCodePoints(body.filename.trim(), FILENAME_MAX_LENGTH) : "") ||
    "upload";
  const baseCaption = typeof body.baseCaption === "string" ? body.baseCaption.trim() : "";
  // 2026-11-01 scale audit (jobs, event size): the library caption is replayed into the
  // composer and from there into a publish event, so it is capped like a post's
  // caption - measured on the trimmed value, which is what is stored.
  const overlongCaption = findOverlongCaption({ baseCaption });
  if (overlongCaption) return captionTooLongResponse(overlongCaption);

  // R105-A: a file this workspace already registered is answered with its item,
  // never a second row (deleting one of two rows for one file would remove the
  // other's file). A lookup, not a unique index: older data may hold pairs.
  const registered = await prisma.mediaItem.findFirst({
    where: { workspaceId: context.workspace.id, storageLocation: blobUrl, deletedAt: null },
    orderBy: { createdAt: "asc" },
  });
  if (registered) return NextResponse.json({ mediaItem: toMediaItemDto(registered) }, { status: 200 });

  // F5: the size counts against the workspace's storage limit, so it and the
  // type come from storage itself; the body's mimeType and sizeBytes are
  // ignored. The image/video rule is shared with POST /api/posts.
  const stored = await readStoredMedia(blobUrl, head);
  if (!stored.ok) {
    return NextResponse.json({ error: stored.error }, { status: 400 });
  }
  const { mimeType, sizeBytes } = stored.value;

  // Team Workspaces (Task 4): stamps the caller's ACTIVE workspace directly
  // (replaces the Task 2 `resolveWorkspaceForUser` bridge, which always
  // resolved the caller's PERSONAL workspace).
  const mediaItem = await prisma.mediaItem.create({
    data: {
      userId: context.user.id,
      workspaceId: context.workspace.id,
      storageLocation: blobUrl,
      originalFilename: filename,
      mimeType,
      sizeBytes,
      baseCaption,
    },
  });
  // SEC-1 (post-release review Task C): echo the display DTO, not the raw
  // row — the raw MediaItem carries userId/workspaceId/metadata/deletedAt,
  // none of which the client needs (media-library already types this
  // response as MediaItemDto).
  return NextResponse.json({ mediaItem: toMediaItemDto(mediaItem) }, { status: 201 });
}
