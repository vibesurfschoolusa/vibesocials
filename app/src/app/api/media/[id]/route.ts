import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { toMediaItemDto } from "@/lib/mediaDto";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { deletedMediaData } from "@/server/jobs/deletedMediaData";
import { deleteBlobUnlessShared } from "@/server/jobs/mediaBlob";
import { TERMINAL_POST_JOB_STATUSES } from "@/server/jobs/mediaRetention";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";

interface MediaItemRouteContext {
  params: Promise<{ id: string }> | { id: string };
}

/**
 * Pure 409 predicate for `DELETE /api/media/[id]` (Roadmap Phase 2): a media
 * item may be deleted only while NO non-terminal PostJob still references it
 * (an active/scheduled post may still need the blob). Takes just the count so
 * it's unit-testable without a database — mirrors `isMediaSweepEligible` in
 * `mediaRetention.ts`.
 */
/** R31: a library item that is gone (deleted, or in another workspace), never a bare "Not found". */
export const MEDIA_GONE_TEXT = "This file no longer exists.";

export function isMediaDeletable(nonTerminalJobCount: number): boolean {
  return nonTerminalJobCount === 0;
}

/**
 * R96-O item 2: how many posts matching `which` use the file, each once. A post
 * with several photos has a PostJobMedia row for its first photo too, which is
 * its PostJob.mediaItemId, so those rows are left out of the second count. Two
 * counts, so each stays an index lookup by mediaItemId (an OR across both
 * tables would not).
 */
async function postsUsingMedia(tx: Prisma.TransactionClient, id: string, which: Prisma.PostJobWhereInput): Promise<number> {
  const asFirstFile = await tx.postJob.count({ where: { mediaItemId: id, ...which } });
  // 07a: a post with several photos uses its later photos through PostJobMedia only.
  const asLaterPhoto = await tx.postJobMedia.count({
    where: { mediaItemId: id, postJob: { ...which, mediaItemId: { not: id } } },
  });
  return asFirstFile + asLaterPhoto;
}

/** R96-O item 2: the refusal names how many unsent posts use the file. */
function mediaInUseText(count: number): string {
  return count <= 1
    ? "A post that hasn't gone out yet uses this file. If it's a draft, awaiting approval or scheduled, delete or cancel it in Queue first. If it's pending or in progress, wait until it has finished."
    : `${count} posts that haven't gone out yet use this file. If one is a draft, awaiting approval or scheduled, delete or cancel it in Queue first. If one is pending or in progress, wait until it has finished.`;
}

/**
 * R97-F 2 and R98: the posts that still need their file, as Activity's "Had a
 * problem" lists them, cancelled left out: a failed post (Send again takes it,
 * even with no platform results: no connection when it came due, the stale
 * sweep) or a post with a failed platform (Retry takes it; one that went out
 * elsewhere reads "completed", so the job status alone missed it).
 */
function postsThatHadAProblem(workspaceId: string): Prisma.PostJobWhereInput {
  return {
    workspaceId,
    status: { not: "cancelled" },
    OR: [{ status: "failed" }, { results: { some: { status: "failed" } } }],
  };
}

/**
 * R96-O item 2: Retry refuses a post whose file was deleted (retry route,
 * MEDIA_UNAVAILABLE), so a delete is refused once with this, and the Media
 * page's dialog shows it until the second Delete (`?failedPostsOk=1`). A page
 * loaded before that release never sends the flag, so the last sentence tells
 * its reader to reload; on a current page the second Delete goes through.
 */
function failedPostsText(count: number): string {
  const again = "If this message comes back, reload the page and delete it again.";
  return count === 1
    ? `1 post that had a problem uses this file. After you delete it, it can't be sent again or retried. To delete it anyway, press Delete again. ${again}`
    : `${count} posts that had a problem use this file. After you delete it, they can't be sent again or retried. To delete it anyway, press Delete again. ${again}`;
}

/**
 * GET /api/media/[id]
 *
 * Auth + workspace scoped single-item lookup, used by the post composer's
 * "reuse this media" flow (Roadmap Phase 2) to prefill caption/overrides and
 * render a preview without re-fetching the entire library. Team Workspaces
 * (Task 4): any member of the workspace may look up (and reuse) any item in
 * its shared library, not just their own uploads (design §1). Returns the
 * same display-only DTO as `GET /api/media` (see `src/lib/mediaDto.ts`) —
 * never `userId` or internal lifecycle columns.
 *
 * NOTE: viewing here and attaching via POST /api/posts (Task 5) are both
 * workspace-scoped now — any member may reuse any item in the shared
 * library, not just their own uploads (see assertMediaItemReusable in
 * server/jobs/posting.ts).
 */
export async function GET(request: NextRequest, context: MediaItemRouteContext) {
  const workspaceContext = await getWorkspaceContext();

  if (!workspaceContext) {
    return signedOutResponse();
  }

  // R32: the page's workspace, so Create's reuse-a-file read never opens another one's file.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), workspaceContext);
  if (workspaceRefusal) return workspaceRefusal;

  const { id } = await Promise.resolve(context.params);

  const item = await prisma.mediaItem.findFirst({
    where: { id, workspaceId: workspaceContext.workspace.id, deletedAt: null },
    select: {
      id: true,
      storageLocation: true,
      originalFilename: true,
      mimeType: true,
      sizeBytes: true,
      baseCaption: true,
      perPlatformOverrides: true,
      createdAt: true,
    },
  });

  if (!item) {
    return NextResponse.json({ error: MEDIA_GONE_TEXT }, { status: 404 });
  }

  return NextResponse.json({ item: toMediaItemDto(item) }, { status: 200 });
}

/**
 * PATCH /api/media/[id] — the "not for auto-fill" mark (weekly auto-fill).
 * Body `{ workspaceId, leaveOutOfAutoFill }`; any member may set it, and clear
 * it unless posts need approval: auto-fill posts a file without asking, so then
 * only an owner may take one back in (red team follow-up 2026-12-24).
 * Setting only stamps a file that is not marked yet, so marking twice keeps the
 * first time. A deleted file and another workspace's file answer the same 404.
 */
export async function PATCH(request: NextRequest, context: MediaItemRouteContext) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const workspaceContext = await getWorkspaceContext();
  if (!workspaceContext) return signedOutResponse();
  if (!body) return invalidJsonBodyResponse();

  const workspaceRefusal = renderedWorkspaceRefusal(body.workspaceId, workspaceContext);
  if (workspaceRefusal) return workspaceRefusal;

  const blocked = accessBlockResponse(workspaceContext);
  if (blocked) return blocked;

  const rateLimit = await checkRateLimit({
    userId: workspaceContext.user.id,
    route: "media/auto-fill-mark",
    limit: 30,
    windowMs: 10 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  if (typeof body.leaveOutOfAutoFill !== "boolean") {
    return NextResponse.json({ error: "Send leaveOutOfAutoFill as true or false." }, { status: 400 });
  }
  const leaveOut = body.leaveOutOfAutoFill;
  if (!leaveOut && workspaceContext.workspace.requireApproval && workspaceContext.role !== "owner") {
    return NextResponse.json(
      {
        code: "OWNER_ONLY",
        error:
          "Posts here need an owner's approval, so only an owner can take a file back into auto-fill. Ask an owner to use Undo.",
      },
      { status: 403 },
    );
  }

  const { id } = await Promise.resolve(context.params);
  const workspaceId = workspaceContext.workspace.id;
  const item = await prisma.mediaItem.findFirst({
    where: { id, workspaceId, deletedAt: null },
    select: { id: true },
  });
  if (!item) return NextResponse.json({ error: MEDIA_GONE_TEXT }, { status: 404 });

  await prisma.mediaItem.updateMany({
    where: { id, workspaceId, deletedAt: null, ...(leaveOut ? { autoFillSkippedAt: null } : {}) },
    data: { autoFillSkippedAt: leaveOut ? new Date() : null },
  });

  return NextResponse.json({ ok: true, leftOutOfAutoFill: leaveOut });
}

/**
 * DELETE /api/media/[id]
 *
 * Auth + workspace scoped soft-delete (Roadmap Phase 2). 404 if the item
 * doesn't exist, isn't in the caller's active workspace, or was already
 * deleted (never 403 here — no existence oracle for a foreign workspace's
 * item). Team Workspaces (Task 4, design §1 permission matrix): any member
 * may delete their OWN upload; deleting someone ELSE's requires the
 * workspace owner role — 403 otherwise. 409 if it's still referenced by a
 * non-terminal PostJob (`isMediaDeletable`), with how many; R96-O item 2: also
 * 409 MEDIA_USED_BY_FAILED_POSTS, with how many, when failed posts use it and
 * the request lacks `?failedPostsOk=1` (they can't be retried after). On success, stamps `deletedAt`
 * (the row itself is kept — history/captions depend on it, matching the Phase 1
 * retention sweep's soft-delete semantics) and removes the blob UNLESS another
 * live MediaItem, in any workspace, references the same URL
 * (`deleteBlobUnlessShared`) — otherwise one member could destroy a teammate's
 * file by re-adding its URL elsewhere and deleting that copy.
 *
 * The row update and the blob `del()` run inside one `$transaction`, marking
 * the row first: if `del()` throws, the whole transaction (including the
 * row update) rolls back, so a failed blob delete can never be recorded as a
 * successful one — same reasoning as `mediaRetentionSweep` in
 * `inngest-functions.ts`. The transaction takes a `SELECT ... FOR UPDATE` row
 * lock on the MediaItem before counting referencing jobs, so it serializes with
 * a concurrent reuse (which takes the same lock) — closing the check-then-act
 * race exactly as the retention sweep does.
 */
export async function DELETE(request: NextRequest, context: MediaItemRouteContext) {
  const workspaceContext = await getWorkspaceContext();

  if (!workspaceContext) {
    return signedOutResponse();
  }

  // R31 pages L2: the page's workspace (`?workspaceId=`; a DELETE has no body),
  // so a library left open on another workspace deletes nothing.
  const workspaceRefusal = renderedWorkspaceRefusal(
    new URL(request.url).searchParams.get("workspaceId") ?? undefined,
    workspaceContext,
  );
  if (workspaceRefusal) return workspaceRefusal;

  const { id } = await Promise.resolve(context.params);
  const failedPostsOk = new URL(request.url).searchParams.get("failedPostsOk") === "1";

  // `userId` (the uploader) is selected here — not for the workspace scope
  // itself, but so the permission check below can compare it against the
  // caller without a second query. `metadata` and `originalFilename` are what
  // deletedMediaData clears on a file a client sent (G4).
  const item = await prisma.mediaItem.findFirst({
    where: { id, workspaceId: workspaceContext.workspace.id, deletedAt: null },
    select: { id: true, userId: true, storageLocation: true, metadata: true, originalFilename: true },
  });

  if (!item) {
    return NextResponse.json({ error: MEDIA_GONE_TEXT }, { status: 404 });
  }

  // Team Workspaces (Task 4, design §1): the uploader or the workspace owner
  // — anyone else gets a 403, not a 404 (the item's existence is already
  // established for this workspace by the query above, so there's no
  // existence oracle to protect here).
  const isUploader = item.userId === workspaceContext.user.id;
  const isOwner = workspaceContext.role === "owner";
  if (!isUploader && !isOwner) {
    // R59 pages-a-2 L1: a client's file is saved under an owner, so the card's
    // "From <name>" is no one the member can ask; and a workspace can have
    // several owners.
    const metadata = item.metadata;
    const fromClient =
      typeof metadata === "object" &&
      metadata !== null &&
      !Array.isArray(metadata) &&
      (metadata as Record<string, unknown>).source === "upload_link";
    return NextResponse.json(
      {
        error: fromClient
          ? "Only a workspace owner can delete a file your client sent. Ask an owner to delete it."
          : "Only the person who uploaded this file or a workspace owner can delete it. Ask one of them.",
      },
      { status: 403 },
    );
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      // Lock the MediaItem row FIRST (same FOR UPDATE lock the reuse helper and
      // retention sweep take) so the count below sees any reuse that committed
      // before the lock was granted, and a reuse arriving after this delete
      // blocks then aborts — closing the check-then-act race with a reuse.
      await tx.$executeRaw`SELECT id FROM "MediaItem" WHERE id = ${id} FOR UPDATE`;

      const unsentPostCount = await postsUsingMedia(tx, id, { status: { notIn: [...TERMINAL_POST_JOB_STATUSES] } });
      if (!isMediaDeletable(unsentPostCount)) {
        return { ok: false as const, refusal: "unsent" as const, count: unsentPostCount };
      }
      if (!failedPostsOk) {
        const failedPostCount = await postsUsingMedia(tx, id, postsThatHadAProblem(workspaceContext.workspace.id));
        if (failedPostCount > 0) return { ok: false as const, refusal: "failed" as const, count: failedPostCount };
      }

      // Mark the row first, then remove the blob: if `del` throws, the whole
      // transaction rolls back, so we never record a delete we didn't
      // actually perform (`del` is idempotent for an already-missing blob,
      // so a retried DELETE after a transient failure is safe). The blob is
      // removed only when no OTHER live MediaItem (any workspace) references
      // the same URL — otherwise this row is soft-deleted and the file stays
      // for whoever still uses it.
      await tx.mediaItem.update({
        where: { id },
        data: deletedMediaData(item, new Date()),
      });
      // A video's stills cascade only on a hard delete, and the row is kept,
      // so they go here, with the file, as the privacy page promises.
      await tx.mediaVideoFrames.deleteMany({ where: { mediaItemId: id, workspaceId: workspaceContext.workspace.id } });
      await deleteBlobUnlessShared(tx, item);

      return { ok: true as const };
    }, { timeout: 15000 });

    if (!outcome.ok && outcome.refusal === "failed") {
      return NextResponse.json(
        {
          error: failedPostsText(outcome.count),
          code: "MEDIA_USED_BY_FAILED_POSTS",
          failedPostCount: outcome.count,
        },
        { status: 409 },
      );
    }
    if (!outcome.ok) {
      return NextResponse.json(
        {
          // R42 pages-a L4 and review: true for every post refused here (draft, awaiting approval,
          // scheduled, pending, in progress), with the step that frees the file for each.
          error: mediaInUseText(outcome.count),
          code: "MEDIA_IN_USE",
          unsentPostCount: outcome.count,
        },
        { status: 409 },
      );
    }
  } catch (error) {
    logger.error("[DELETE /api/media/[id]] Unexpected error", {
      id,
      error,
      userId: workspaceContext.user.id,
      workspaceId: workspaceContext.workspace.id,
    });
    // R42 review: the storage delete can land before the commit fails, so this never says nothing
    // changed; trying again is safe (`del` is idempotent). The code tells the page this 5xx is ours.
    return NextResponse.json(
      { error: "Couldn't delete the file. Try again in a moment.", code: "MEDIA_DELETE_FAILED" },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
