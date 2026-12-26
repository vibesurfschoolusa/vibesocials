import { randomUUID } from "node:crypto";

import { NextResponse, type NextRequest } from "next/server";

import { needsApproval } from "@/lib/approval";
import { CLIENT_MARKS_CLEARED } from "@/lib/clientMarks";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { inngest } from "@/lib/inngest";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { logger } from "@/lib/logger";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { isUnconfirmedResult } from "@/lib/postsDto";
import { connectionStep, leftOutSentence, retryAllPlan, type ConnectionStep, type LeftOut } from "@/lib/retryAll";
import { getWorkspaceContext } from "@/lib/workspace";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { retryConnectMessage, retryReconnectMessage } from "@/lib/ownerStepAnswers";
import { recomputeAndStorePostJobStatus } from "@/server/jobs/failPendingResults";
import { buildRetryEvent } from "@/server/jobs/posting";
import { isPostMediaComplete } from "@/server/jobs/postMedia";
import { reserveRetry, withdrawRetry } from "@/server/usage/usageLog";
import { Prisma, type Platform } from "@prisma/client";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { POST_GONE_TEXT } from "@/lib/postMovedOn";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";

interface RetryRouteContext {
  params: Promise<{ postJobId: string }> | { postJobId: string };
}

// Retry all with nothing failed: before the claim (the usual case, every
// platform already retried or out) and after it (another retry won the race).
const NOTHING_FAILED_TEXT =
  "Nothing to retry: none of this post's platforms has failed. Activity now shows where it stands.";

/**
 * R58 publishing-flow L2: Retry all lost the claim to another retry. With
 * platforms still left out (to reconnect, or unconfirmed), "none has failed"
 * is untrue, so it names what is already being retried and keeps their notice.
 */
function lostRaceText(included: readonly Platform[], leftOutNotice: string | null): string {
  if (!leftOutNotice) return NOTHING_FAILED_TEXT;
  const labels = included.map(platformLabel);
  const names = labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  const verb = labels.length === 1 ? "is already being retried or has gone out" : "are already being retried or have gone out";
  return `${names} ${verb}. Activity now shows where it stands. ${leftOutNotice}`;
}

/**
 * Parsed retry request: retry every failed platform, or one named platform.
 */
export type RetryTarget =
  | { kind: "all" }
  | { kind: "platform"; platform: Platform };

/**
 * Pure request-body validator for `POST /api/posts/[postJobId]/retry`. Split
 * out (no DB, no auth) so the accept/reject matrix is unit-testable in
 * isolation — mirrors the `isMediaDeletable` / `assertMediaItemReusable`
 * pattern. `retryAllFailed: true` wins if a caller somehow sends both.
 */
export function parseRetryBody(body: unknown): RetryTarget | { error: string } {
  if (typeof body !== "object" || body === null) {
    return { error: "Body must be an object with `platform` or `retryAllFailed`." };
  }

  const { platform, retryAllFailed } = body as {
    platform?: unknown;
    retryAllFailed?: unknown;
  };

  if (retryAllFailed === true) {
    return { kind: "all" };
  }

  if (typeof platform === "string") {
    if (!(PLATFORM_ORDER as readonly string[]).includes(platform)) {
      return { error: "Unknown platform." };
    }
    return { kind: "platform", platform: platform as Platform };
  }

  return { error: "Provide `platform` (one) or `retryAllFailed: true`." };
}

/** "connect" when `platform` has no connection in the workspace, "reconnect" when it is flagged, else null. */
async function needsReconnect(workspaceId: string, platform: Platform): Promise<ConnectionStep | null> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform } },
    select: { needsReconnect: true },
  });
  return connectionStep(connection);
}

/**
 * POST /api/posts/[postJobId]/retry — Roadmap Phase 3.
 *
 * Re-publishes previously failed platform(s) of an existing post without
 * touching the ones that already succeeded. Auth + ownership scoped (404 if the
 * job isn't the caller's). Body: `{ platform }` (one) or `{ retryAllFailed:
 * true }`.
 *
 * Two subtle guards:
 *  - IDEMPOTENCY: each target platform is flipped `failed -> pending` via an
 *    ATOMIC conditional `updateMany({ where: { status: "failed" } })`. Only a
 *    row still in `failed` flips; a double-click or a concurrent retry that
 *    already claimed it gets `count === 0` and is dropped, so a live post is
 *    never created twice (publishing is NOT idempotent). If NOTHING was
 *    eligible -> 409.
 *  - RATE LIMIT: a tight per-user bucket (abuse = duplicate live posts).
 *
 * On success it sets `PostJob.status = in_progress` and emits
 * `post/retry.requested` for the `retryPlatforms` Inngest function.
 */
export async function POST(request: NextRequest, context: RetryRouteContext) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const rawBody = await readJsonObject(request);
  const workspaceContext = await getWorkspaceContext();

  if (!workspaceContext) {
    return signedOutResponse();
  }
  if (!rawBody) {
    return invalidJsonBodyResponse();
  }
  // R31 pages L2: the page's workspace first (lead review: before the pause and plan
  // checks), so a tab left on another workspace acts on nothing and never gets that
  // workspace's pause sentence.
  const workspaceRefusal = renderedWorkspaceRefusal(rawBody.workspaceId, workspaceContext);
  if (workspaceRefusal) return workspaceRefusal;

  // Pause (2026-11-10): a paused workspace cannot create or move work.
  const blocked = accessBlockResponse(workspaceContext);
  if (blocked) return blocked;

  // Tight rate limit right after auth, before any parsing/DB work. Retrying is
  // a live external publish; abuse would create duplicate posts.
  const rateLimit = await checkRateLimit({
    userId: workspaceContext.user.id,
    route: "posts/retry",
    limit: 10,
    windowMs: 5 * 60 * 1000,
  });

  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const { postJobId } = await Promise.resolve(context.params);


  const target = parseRetryBody(rawBody);
  if ("error" in target) {
    return NextResponse.json({ error: target.error }, { status: 400 });
  }

  // Ownership + the data needed to decide eligibility, in one query. Team
  // Workspaces (Task 4): any member of the job's workspace, not just its
  // creator (design §1) — a job in a different workspace 404s exactly like
  // "doesn't exist" (no 403 existence oracle).
  const postJob = await prisma.postJob.findFirst({
    where: { id: postJobId, workspaceId: workspaceContext.workspace.id },
    select: {
      id: true,
      approvedAt: true,
      mediaItemId: true,
      mediaItem: { select: { deletedAt: true } },
      // 07a: a post with several photos has one row per photo (none otherwise).
      media: {
        orderBy: { position: "asc" },
        select: { position: true, mediaItem: { select: { id: true, deletedAt: true } } },
      },
      results: { select: { platform: true, status: true, errorCode: true } },
    },
  });

  if (!postJob) {
    // R31 publishing L4: a sentence, never a bare "Not found".
    return NextResponse.json({ error: POST_GONE_TEXT }, { status: 404 });
  }

  // Red team follow-up 2026-12-24: the same rule as "Send again" (publish/route.ts),
  // so a member can't send by Retry what an owner has not approved.
  if (
    needsApproval({
      requireApproval: workspaceContext.workspace.requireApproval,
      role: workspaceContext.role,
      approvedAt: postJob.approvedAt,
    })
  ) {
    return NextResponse.json(
      {
        code: "AWAITING_APPROVAL",
        // True of an owner's own post too: approvedAt is set only by an approval.
        error: "Post approval is on, so only an owner can retry this post. Ask an owner to use Retry.",
      },
      { status: 409 },
    );
  }

  // The blob must still exist to re-fetch and re-publish (Phase 1 soft-delete
  // removes it). If it's gone, the post can't be retried — only recreated.
  // 07a: a post with several photos needs every photo, so a deleted or missing
  // one is refused the same way, before the user is told it is retrying.
  const photos = postJob.media ?? [];
  const photoGone =
    photos.length > 0 &&
    (!isPostMediaComplete(postJob.mediaItemId, photos) ||
      photos.some((row) => row.mediaItem.deletedAt !== null));
  // A post without a file (2026-11-10) has no media to lose.
  const mediaGone = postJob.mediaItem !== null && postJob.mediaItem.deletedAt !== null;
  if (mediaGone || photoGone) {
    return NextResponse.json(
      {
        error: "This post's media is no longer available — recreate the post.",
        code: "MEDIA_UNAVAILABLE",
      },
      { status: 409 },
    );
  }

  // Candidate platforms: the named one, or (R7 review, points 1 and 2) what
  // the shared Retry all rule covers: failed platforms whose outcome is known
  // and whose connection does not need reconnecting. The others are left
  // out and the answer says why, rather than refusing the rest.
  let candidates: Platform[];
  let leftOut: LeftOut[] = [];
  if (target.kind === "all") {
    const failed = postJob.results.filter((r) => r.status === "failed");
    const dead = new Map<Platform, ConnectionStep>();
    for (const result of failed) {
      if (isUnconfirmedResult(result)) continue;
      const step = await needsReconnect(workspaceContext.workspace.id, result.platform);
      if (step) dead.set(result.platform, step);
    }
    const plan = retryAllPlan(
      failed.map((result) => ({ ...result, unconfirmed: isUnconfirmedResult(result) })),
      (platform) => dead.get(platform) ?? null,
    );
    leftOut = plan.leftOut;
    if (plan.included.length === 0 && leftOut.length > 0) {
      // No connection keeps the RECONNECT_REQUIRED code; its reason says Connect.
      const reconnect = leftOut.find((entry) => entry.reason !== "unconfirmed");
      return NextResponse.json(
        {
          error: leftOutSentence(leftOut, workspaceContext.role),
          code: reconnect ? "RECONNECT_REQUIRED" : "NOTHING_TO_RETRY",
          ...(reconnect ? { platform: reconnect.platform } : {}),
          leftOut,
        },
        { status: 409 },
      );
    }
    candidates = plan.included;
  } else {
    const hasResult = postJob.results.some((r) => r.platform === target.platform);
    if (!hasResult) {
      return NextResponse.json(
        {
          error: "That platform has no result on this post to retry.",
          code: "NOTHING_TO_RETRY",
        },
        { status: 409 },
      );
    }
    candidates = [target.platform];
  }

  if (candidates.length === 0) {
    return NextResponse.json(
      {
        error: NOTHING_FAILED_TEXT,
        code: "NOTHING_TO_RETRY",
      },
      { status: 409 },
    );
  }

  // Reconnect preflight for the named platform ({all} left such platforms out
  // above): if a connection is dead, retrying would just fail again, at the
  // cost of a run. Surface a reconnect signal the client can turn into a
  // "Reconnect … in Settings" link (`platform`), and don't flip anything to
  // pending.
  // Team Workspaces (Task 4): the connection lookup reads the caller's ACTIVE
  // workspace directly off the context (replaces the Task 2
  // `resolveWorkspaceForUser` bridge, which always resolved the caller's
  // PERSONAL workspace — wrong for an invited member acting in someone
  // else's shared workspace).
  const dead: Platform[] = [];
  const step = target.kind === "platform" ? await needsReconnect(workspaceContext.workspace.id, target.platform) : null;
  if (target.kind === "platform" && step) dead.push(target.platform);
  if (dead.length > 0) {
    return NextResponse.json(
      {
        // R10-client-journey L1: only an owner can reconnect. R58 pages-a-4
        // L1: no connection is "connect" (Settings shows only Connect), with
        // the same code; `reason` tells the card which step to show.
        error:
          step === "connect"
            ? retryConnectMessage(dead, workspaceContext.role)
            : retryReconnectMessage(dead, workspaceContext.role),
        code: "RECONNECT_REQUIRED",
        platform: dead[0],
        reason: step,
      },
      { status: 409 },
    );
  }

  // R7-security L1: a retry request is one background run, counted like a
  // post toward the per-person number and the pools, and a post may have a
  // few a day, all its platforms together (Retry all failed is one). R7
  // review, point 7: the run is recorded first and then counted (two clicks
  // at once see each other), before anything is claimed; it is taken back
  // below if nothing is claimed or the hand-over fails.
  const requestId = randomUUID();
  const budget = await reserveRetry({
    workspaceId: workspaceContext.workspace.id,
    postJobId,
    requestId,
    now: new Date(),
    viewerUserId: workspaceContext.user.id,
  });
  if (budget) {
    return NextResponse.json({ error: budget.error, code: budget.code }, { status: 429 });
  }

  // IDEMPOTENCY GUARD: atomically claim each candidate (failed -> pending).
  // Only rows still in `failed` flip; a concurrent/duplicate retry that already
  // claimed a platform sees `count === 0` for it and it's dropped — so the same
  // platform can never be published twice by OUR retries. The flip also clears
  // the result's publish claim (claimRunId / claimedAt, 2026-11-01 scale audit,
  // jobs H6): a result that failed — including one marked PUBLISH_UNCONFIRMED —
  // carries its dead run's claim, and the retry run must be able to take its own.
  // It also drops any saved upload state (2026-11-02 scale audit, jobs, chunked
  // uploads): the retry run uploads from the start, and the old state holds
  // sealed capability URLs of a session that is over.
  //
  // KNOWN LIMITATION (accepted for v1): this cannot stop a provider false
  // negative — if a platform actually published but we recorded `failed`
  // (notably TikTok's TIKTOK_PUBLISH_PENDING, where the video "may still be
  // processing"), a retry creates a second live post. No provider exposes an
  // idempotency key here. A future guard could warn on retrying a timeout-coded
  // failure or persist provider post-ids to dedupe.
  const claims = await Promise.all(
    candidates.map(async (platform) => {
      const { count } = await prisma.postJobResult.updateMany({
        where: { postJobId, platform, status: "failed" },
        data: {
          status: "pending",
          errorCode: null,
          errorMessage: null,
          claimRunId: null,
          claimedAt: null,
          // ...and any deferral a dead run left on it (platform limits).
          deferredUntil: null,
          uploadState: Prisma.DbNull,
        },
      });
      return { platform, claimed: count > 0 };
    }),
  );

  const eligible = claims.filter((c) => c.claimed).map((c) => c.platform);

  if (eligible.length === 0) {
    // Everything was already pending/in-flight/succeeded — nothing this call
    // legitimately claimed. This is the double-click / concurrent-retry stop.
    await withdrawRetry({ postJobId, requestId });
    return NextResponse.json(
      {
        // R57 pages-a-2 L1: Activity shows this answer as it is, so a single
        // platform is named, with why: a teammate's retry claimed it, or it went out.
        error:
          target.kind === "platform"
            ? `${platformLabel(target.platform)} is already being retried or has gone out. Activity now shows where it stands.`
            : lostRaceText(candidates, leftOutSentence(leftOut, workspaceContext.role)),
        code: "NOTHING_TO_RETRY",
        // R59 publishing-flow L2: as the other Retry all 409, so the card
        // swaps Retry for the step the message names.
        ...(leftOut.length > 0 ? { leftOut } : {}),
      },
      { status: 409 },
    );
  }

  // The claim above flipped these rows failed -> pending. If we now fail to move
  // the job to in_progress or to enqueue the retry run, those rows would be stuck
  // `pending` forever with no run to terminalize them — and un-retryable (the
  // claim requires `failed`). So revert them to `failed` on any error here.
  //
  // `inngest.send` can throw AFTER Inngest accepted the event, so the retry run
  // may already be running. The revert therefore touches only rows no run has
  // claimed (`claimRunId: null`, 2026-11-01 scale audit jobs H6): a claimed row
  // belongs to a run that is, or was, calling the platform, and reverting it to
  // `failed` would tell the user "couldn't start" about a post that may be live
  // (inviting a second post). Its run records the real outcome.
  try {
    // Parent job re-enters the running state while the retried platforms publish.
    await prisma.postJob.update({
      where: { id: postJobId },
      // retriedAt keeps the post on Activity's "Had a problem" tab (N3). Sending
      // the post again ends any client mark left on it (R77-L).
      data: { status: "in_progress", retriedAt: new Date(), ...CLIENT_MARKS_CLEARED },
    });

    // Hand off to the background retry function for exactly the claimed platforms.
    // 2026-11-01 scale audit (jobs H6 + H1): the event id is unique per REQUEST
    // (Inngest keeps an id for 24 h, so a fixed per-job id would swallow a
    // legitimate second retry of the job), and the ACTIVE workspace feeds the
    // shared concurrency key.
    await inngest.send(
      buildRetryEvent(
        {
          postJobId,
          userId: workspaceContext.user.id,
          workspaceId: workspaceContext.workspace.id,
          platforms: eligible,
        },
        requestId,
      ),
    );
  } catch (error) {
    console.error("[retry] failed to enqueue retry run; reverting claim", error);
    await withdrawRetry({ postJobId, requestId });
    await prisma.postJobResult.updateMany({
      where: { postJobId, platform: { in: eligible }, status: "pending", claimRunId: null },
      data: {
        status: "failed",
        errorCode: "RETRY_ENQUEUE_FAILED",
        errorMessage: "Couldn't start the retry. Please try again.",
      },
    });
    // Final review F10: the job went `in_progress` above and nothing will move it
    // now, so it would sit there until the 2 h reconciler. Recompute it over ALL its
    // results (row-locked): reverted rows read `failed`, and a row a live run still
    // holds keeps the job `in_progress`. A failure here must not change the 500.
    try {
      await recomputeAndStorePostJobStatus(postJobId);
    } catch (recomputeError) {
      logger.error("[retry] failed to recompute the job status after reverting the claim", {
        postJobId,
        error: recomputeError,
      });
    }
    return NextResponse.json(
      { error: "Couldn't start the retry. Please try again.", code: "RETRY_ENQUEUE_FAILED" },
      { status: 500 },
    );
  }

  const notice = leftOutSentence(leftOut, workspaceContext.role);
  return NextResponse.json(
    { ok: true, retrying: eligible, ...(notice ? { leftOut, notice } : {}) },
    { status: 202 },
  );
}
