import type { Prisma } from "@prisma/client";
import { after, NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import {
  DAY_MS,
  REVIEW_LINK_DAILY_LIMIT_MESSAGE,
  REVIEW_LINK_DECISIONS_PER_DAY,
  REVIEW_LINK_INACTIVE_MESSAGE,
  REVIEW_LINK_IP_LIMIT_MESSAGE,
  REVIEW_LINK_IP_PER_HOUR,
  REVIEW_POST_CHANGED_MESSAGE,
  REVIEW_POST_LOCKED_MESSAGE,
  parseReviewDecision,
  reviewWindowEnd,
} from "@/lib/reviewLink";
import { requestIp } from "@/lib/uploadLink";
import { findActiveReviewLink, notifyOwnersOfClientChange, storyPairWhere } from "@/server/reviewLink";

/**
 * POST /api/review-link/[token]/posts/[postJobId] — the client's decision on
 * one post (2026-11-10), signed out: `{ decision: "approve", version }` or
 * `{ decision: "change", note }`.
 *
 * Each decision is ONE conditional update, matched on the post id, the link's
 * workspace (never the body's), status `scheduled` and the page's 60-day
 * window. Anything else matches no row and answers 409 with nothing written.
 * For a change request that update is the point of no return: the due-scanner
 * claims with its own conditional update (scheduledScanner.ts), so whichever
 * commits first wins and the other changes nothing. A post the scanner just
 * claimed is `in_progress` and gets the 409; a post pulled back here is a
 * `draft` the scanner no longer selects.
 *
 * An approval is also pinned to `version` (the post's updatedAt as the page
 * received it), so it can only land on the text the client saw; a miss on a
 * post still in reach answers the "changed" 409 and the page reloads. A change
 * request is not pinned: stopping a post on an old view is harmless.
 *
 * A change request also clears the members' approval (submittedForApprovalAt,
 * approvedAt, approvedByUserId; lib/approval.ts): an owner approved the post
 * as it was, and a draft still marked approved would let a member edit and
 * schedule it unreviewed. As a plain draft it goes through approval again.
 *
 * F6: a Feed and Story post is two jobs, and the page shows them as one card.
 * In the same transaction as the decision, the same write goes to the other
 * half (storyPairWhere: still scheduled, same time, this workspace). A half the
 * owner cancelled, published, deleted or moved is left alone, so the decision
 * acts on what is left; the owners' email names the Story only when it was
 * pulled back too.
 *
 * Order: the body is checked first (no counting for a refused body), then the
 * per-IP limit (shared with the list route), the lookup, the per-link day
 * limit, the write, and the owners' email after the response.
 */

type RouteContext = { params: Promise<{ token: string; postJobId: string }> };

function tooMany(error: string, retryAfterSeconds: number | undefined): NextResponse {
  return NextResponse.json(
    { error, retryAfterSeconds },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds ?? 60) } },
  );
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const body = await readJsonObject(request);
  if (!body) return invalidJsonBodyResponse();
  const decision = parseReviewDecision(body);
  if (!decision.ok) return NextResponse.json({ error: decision.error }, { status: 400 });

  const ipLimit = await checkRateLimit({
    userId: `ip:${requestIp(request)}`,
    route: "review-link/ip",
    limit: REVIEW_LINK_IP_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    failClosed: true,
  });
  if (ipLimit.unavailable) return limitUncheckedResponse();
  if (!ipLimit.allowed) return tooMany(REVIEW_LINK_IP_LIMIT_MESSAGE, ipLimit.retryAfterSeconds);

  const { token, postJobId } = await context.params;
  const link = await findActiveReviewLink(token);
  if (!link) return NextResponse.json({ error: REVIEW_LINK_INACTIVE_MESSAGE }, { status: 404 });

  const dayLimit = await checkRateLimit({
    userId: `review-link:${link.id}`,
    route: "review-link/decision-day",
    limit: REVIEW_LINK_DECISIONS_PER_DAY,
    windowMs: DAY_MS,
    failClosed: true,
  });
  if (dayLimit.unavailable) return limitUncheckedResponse();
  if (!dayLimit.allowed) return tooMany(REVIEW_LINK_DAILY_LIMIT_MESSAGE, dayLimit.retryAfterSeconds);

  const now = new Date();
  const where = {
    id: postJobId,
    workspaceId: link.workspaceId,
    status: "scheduled" as const,
    scheduledFor: { lte: reviewWindowEnd(now) },
  };

  const update: Prisma.PostJobUpdateManyArgs =
    decision.decision === "approve"
      ? {
          where: { ...where, updatedAt: decision.version },
          // updatedAt set by hand (Prisma keeps an explicit value), so the new
          // version is known without a read and can go back in the answer.
          data: { clientApprovedAt: now, clientChangeRequestedAt: null, clientNote: null, updatedAt: now },
        }
      : {
          where,
          data: {
            status: "draft",
            clientChangeRequestedAt: now,
            clientNote: decision.note,
            clientApprovedAt: null,
            submittedForApprovalAt: null,
            approvedAt: null,
            approvedByUserId: null,
          },
        };

  let count: number;
  let withStory = false;
  try {
    ({ count, withStory } = await prisma.$transaction(async (tx) => {
      const decided = await tx.postJob.updateMany(update);
      if (decided.count === 0) return { count: 0, withStory: false };
      // The post and any Story naming it: is there another half to take?
      const rows = await tx.postJob.findMany({
        where: { workspaceId: link.workspaceId, OR: [{ id: postJobId }, { storyOfPostJobId: postJobId }] },
        select: { id: true, storyOfPostJobId: true, scheduledFor: true },
      });
      const job = rows.find((row) => row.id === postJobId);
      if (!job || (job.storyOfPostJobId === null && rows.length === 1)) {
        return { count: decided.count, withStory: false };
      }
      const pair = await tx.postJob.updateMany({ where: storyPairWhere(link.workspaceId, job), data: update.data });
      return { count: decided.count, withStory: pair.count > 0 };
    }));
  } catch (error) {
    logger.error("[review-link] Couldn't save a decision", { error, linkId: link.id });
    return NextResponse.json({ error: "Couldn't save that. Try again." }, { status: 500 });
  }

  if (count === 0) {
    // An approval that missed, read (never written) with the write's scope minus
    // the version. Still in reach and still approved: the only change was an
    // approval of this client's own (two phones, or a retry after a lost
    // answer), since an owner's edit clears it, so it stands. In reach but not
    // approved: the post changed. Out of reach: it can no longer be changed here.
    let current: { updatedAt: Date; clientApprovedAt: Date | null } | null = null;
    if (decision.decision === "approve") {
      try {
        current = await prisma.postJob.findFirst({
          where,
          select: { updatedAt: true, clientApprovedAt: true },
        });
      } catch (error) {
        logger.error("[review-link] Couldn't tell why an approval missed", { error, linkId: link.id });
      }
    }
    if (current?.clientApprovedAt) {
      // `already`: this request wrote nothing. The page reloads on it rather
      // than marking its card, because it may still show text from before an
      // edit that someone else with the link has since approved.
      return NextResponse.json({
        ok: true,
        state: "approved",
        version: current.updatedAt.toISOString(),
        already: true,
      });
    }
    // R29 client-journey L2: a change request that missed. Still held as a
    // draft for this very note (Send again after a lost answer, or two
    // phones): it stands, so it answers `already`, with nothing written or
    // emailed again. An owner's action (publish, schedule again, approve)
    // ends the hold, and another note was not this request: both refused.
    if (decision.decision === "change") {
      let stands = false;
      try {
        stands =
          (await prisma.postJob.findFirst({
            where: {
              ...where,
              status: "draft",
              clientChangeRequestedAt: { not: null },
              clientNote: decision.note,
            },
            select: { id: true },
          })) !== null;
      } catch (error) {
        logger.error("[review-link] Couldn't tell why a change request missed", { error, linkId: link.id });
      }
      if (stands) {
        return NextResponse.json({ ok: true, state: "change_requested", note: decision.note, already: true });
      }
    }
    return NextResponse.json(
      { error: current ? REVIEW_POST_CHANGED_MESSAGE : REVIEW_POST_LOCKED_MESSAGE },
      { status: 409 },
    );
  }

  try {
    await prisma.workspaceReviewLink.update({ where: { id: link.id }, data: { lastUsedAt: now } });
  } catch (error) {
    // Only the owner's "last used" display: the decision itself is saved.
    logger.error("[review-link] Couldn't stamp the link's last use (ignored)", { error, linkId: link.id });
  }

  if (decision.decision === "approve") {
    return NextResponse.json({ ok: true, state: "approved", version: now.toISOString() });
  }

  // After the response: the email never delays or fails the client's request.
  const note = decision.note;
  after(async () => {
    try {
      await notifyOwnersOfClientChange({
        postJobId,
        workspaceId: link.workspaceId,
        workspaceName: link.workspaceName,
        linkId: link.id,
        note,
        requestedAt: now,
        ...(withStory ? { withStory: true } : {}),
      });
    } catch (error) {
      logger.error("[review-link] Owner email failed (ignored)", { error, linkId: link.id });
    }
  });

  // The note as stored, so the card shows what the owners will read.
  return NextResponse.json({ ok: true, state: "change_requested", note });
}
