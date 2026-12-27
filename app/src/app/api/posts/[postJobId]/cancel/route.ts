import { NextResponse, type NextRequest } from "next/server";
import type { PostJobStatus } from "@prisma/client";

import { getWorkspaceContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { cancelData } from "@/lib/approval";
import { readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { lostRaceAnswer, POST_GONE_TEXT, postMovedOnText } from "@/lib/postMovedOn";
import { MUTABLE_POST_JOB_STATUSES } from "@/lib/scheduling";
import { finishPostJob } from "@/server/jobs/failPendingResults";
import { POSTED_JOB_FILTER } from "@/server/jobs/mediaRetention";

import { applyToPair, readPairHalf, wantsPair } from "../pairRule";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";

interface PostJobRouteContext {
  params: Promise<{ postJobId: string }> | { postJobId: string };
}

/**
 * Generous throttle for the queue mutation endpoints (cancel/edit/delete).
 * They're DB-only with no external cost — unlike posts/publish — so the limit is
 * high; it exists only so a runaway client can't hammer the DB, matching the
 * "every guarded route" convention (review Minor #2).
 */
const MUTATE_RATE_LIMIT = { route: "posts/mutate", limit: 60, windowMs: 5 * 60 * 1000 } as const;

/**
 * POST /api/posts/[postJobId]/cancel — Roadmap Phase 5 (§6.2).
 *
 * Cancel a scheduled or draft post. A plain DB update — there is no Inngest run
 * to tear down (the cron simply never claims a `cancelled` job), so cancel is
 * race-free. Auth + ownership scoped. Only `scheduled`/`draft` may be cancelled;
 * a job already `in_progress`/terminal returns 409.
 *
 * The guard is a single ATOMIC conditional `updateMany` (id + workspace +
 * status in the cancelable set): if the cron claims the job (scheduled →
 * in_progress) at the same instant, exactly one of the two updates wins — the
 * cancel then sees count === 0 and 409s rather than cancelling a post that
 * already went live.
 *
 * Approval (2026-11-01 audit): cancelling a post that is awaiting approval is
 * the member WITHDRAWING it — owners reject through the approval route — so
 * the same write also clears `submittedForApprovalAt` (`cancelData`), and the
 * post reads back as approval state "none" rather than "rejected". The write is
 * pinned to the approval columns it was decided from, so a submission or
 * decision landing mid-request 409s instead of being mislabelled.
 *
 * R3-client-journey M1: with `{ includePair: true }` (a Feed and Story card)
 * the same write also cancels the other half, in one transaction, and the
 * answer's `otherHalf` says what happened to it (pairRule.ts). The answer
 * keeps R2's `pair` string too, for a tab still running the old Queue.
 */
export async function POST(request: NextRequest, context: PostJobRouteContext) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const workspaceContext = await getWorkspaceContext();

  if (!workspaceContext) {
    return signedOutResponse();
  }

  const rateLimit = await checkRateLimit({ userId: workspaceContext.user.id, ...MUTATE_RATE_LIMIT });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const { postJobId } = await Promise.resolve(context.params);
  // R31 pages L2: the page's workspace, so a tab left on another workspace acts on nothing.
  const workspaceRefusal = renderedWorkspaceRefusal(body?.workspaceId, workspaceContext);
  if (workspaceRefusal) return workspaceRefusal;
  // Without `includePair: true` this post is cancelled alone.
  const includePair = wantsPair(body);
  // R79-P: the version the Queue card showed (`shownUpdatedAt`). A stale card
  // never stops a post someone fixed or moved since: the write is pinned to
  // it, and a miss answers POST_CHANGED (lostRaceAnswer). None sent: as before.
  let shownVersion: Date | null = null;
  if (body?.shownUpdatedAt !== undefined) {
    const parsed = typeof body.shownUpdatedAt === "string" ? new Date(body.shownUpdatedAt) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) {
      return NextResponse.json({ error: "shownUpdatedAt must be an ISO-8601 timestamp." }, { status: 400 });
    }
    shownVersion = parsed;
  }

  // R30 publishing L1: a post that moved on says what happened and to check Activity.
  const notCancelable = (status: PostJobStatus | null | undefined) =>
    NextResponse.json(
      {
        error: postMovedOnText(status, "cancelled") ?? "Only scheduled or draft posts can be cancelled.",
        code: "NOT_CANCELABLE",
      },
      { status: 409 },
    );

  // Team Workspaces (Task 4): any member of the job's workspace, not just its
  // creator (design §1 — cancel is unrestricted by role). A job in another
  // workspace doesn't match and 404s like "doesn't exist" (no 403 oracle).
  const workspaceId = workspaceContext.workspace.id;
  const job = await prisma.postJob.findFirst({
    where: { id: postJobId, workspaceId },
    select: {
      id: true,
      status: true,
      submittedForApprovalAt: true,
      approvedAt: true,
      storyOfPostJobId: true,
      mediaItemId: true,
      autoFillRunId: true,
      media: { select: { mediaItemId: true } },
    },
  });

  if (!job) {
    // R31 publishing L4: a sentence, never a bare "Not found".
    return NextResponse.json({ error: POST_GONE_TEXT }, { status: 404 });
  }

  if (!MUTABLE_POST_JOB_STATUSES.includes(job.status)) {
    return notCancelable(job.status);
  }

  const half = await readPairHalf(workspaceId, job, includePair);
  const result = await applyToPair({
    main: { ...job, id: postJobId },
    half,
    // finishPostJob also stamps the post's media as used now, so the retention
    // sweep counts its 30 days from the cancel (review round 2, item 6).
    write: async (db, row) =>
      (await finishPostJob(db, {
        where: {
          id: row.id,
          workspaceId,
          status: { in: [...MUTABLE_POST_JOB_STATUSES] },
          submittedForApprovalAt: row.submittedForApprovalAt,
          approvedAt: row.approvedAt,
          // Only the addressed post; the other half follows the pair rule.
          ...(shownVersion && row.id === postJobId ? { updatedAt: shownVersion } : {}),
        },
        data: cancelData(row),
      })) === 1,
    wording: { done: "was cancelled too", verb: "cancelled" },
  });

  if (!result.ok) {
    // Lost the race (the scanner claimed it, or, R58 pages-a-3 L2, an owner
    // approved meanwhile: the write is pinned to the approval fields). The post
    // read again decides the answer (lostRaceAnswer).
    const now = await prisma.postJob.findFirst({ where: { id: postJobId, workspaceId }, select: { status: true } });
    return NextResponse.json(lostRaceAnswer(now, "cancelled", { code: "NOT_CANCELABLE" }), { status: 409 });
  }

  // Weekly auto-fill: cancelling a post auto-fill booked says "not this one", so
  // its files stay out of later weeks. Only after the cancel really changed the
  // row (a lost race returned above), and never for a post a person made.
  // The post is already cancelled, so a failed mark must not turn that into an error.
  // Every photo of a post with several, each on its own: a failure on one leaves
  // the others marked, and no two photos' locks are held at once.
  const autoFilledFiles =
    job.autoFillRunId && job.mediaItemId
      ? new Set([job.mediaItemId, ...job.media.map((photo) => photo.mediaItemId)])
      : [];
  for (const mediaItemId of autoFilledFiles) {
    try {
      await prisma.$transaction(async (tx) => {
        // The lock a new post on this file takes (createPostJobForExistingMedia),
        // so a post made meanwhile is either counted below or stamps after us.
        await tx.$executeRaw`SELECT id FROM "MediaItem" WHERE id = ${mediaItemId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
        await tx.mediaItem.updateMany({
          where: { id: mediaItemId, workspaceId, autoFillSkippedAt: null },
          data: { autoFillSkippedAt: new Date() },
        });
        // R20: auto-fill books only files never used, so with no other post on
        // the file, never used is its true state again (the booking and the
        // cancel stamped it). Undo in Media then brings it back to the pool.
        // "Other post" is the sweep's rule: a cancelled post a person made still
        // counts, so the file keeps its clock instead of restarting from upload.
        const otherPosts = await tx.postJob.count({
          where: { mediaItemId, workspaceId, ...POSTED_JOB_FILTER },
        });
        const otherPhotoUses = await tx.postJobMedia.count({
          where: { mediaItemId, postJob: { workspaceId, ...POSTED_JOB_FILTER } },
        });
        if (otherPosts === 0 && otherPhotoUses === 0) {
          await tx.mediaItem.updateMany({ where: { id: mediaItemId, workspaceId }, data: { lastUsedAt: null } });
        }
      });
    } catch (error) {
      logger.error("[POST /api/posts/[postJobId]/cancel] Could not mark the file out of auto-fill", {
        postJobId,
        error,
        workspaceId,
      });
    }
  }

  return NextResponse.json(
    {
      ok: true,
      status: "cancelled",
      ...(includePair ? { pair: oldPairAnswer(half, result.pair) } : {}),
      ...(result.pair ? { otherHalf: result.pair } : {}),
    },
    { status: 200 },
  );
}

/**
 * The answer's `pair` string as R2's Queue reads it, for a tab still running
 * that code: "cancelled", "not_cancelable" (it had moved on or changed), or
 * "none" (no other half, or one already cancelled). The new Queue reads
 * `otherHalf`.
 */
function oldPairAnswer(
  half: { status: string } | null,
  report: { changed: boolean } | null,
): "cancelled" | "not_cancelable" | "none" {
  if (!half || half.status === "cancelled") return "none";
  return report?.changed ? "cancelled" : "not_cancelable";
}
