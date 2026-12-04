import type { Platform } from "@prisma/client";

import { AWAITING_APPROVAL } from "@/lib/approval";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { consumeFixedWindow, rateLimitWindow } from "@/lib/rateLimit";
import { personLabel } from "@/lib/usageLimits";
import { buildApprovalRequestedEmail } from "@/server/notifications/approvalEmail";
import { sendEmail } from "@/server/notifications/email";
import { releaseOnceADayKey } from "@/server/notifications/onceADay";

/**
 * R73: at most one approval email per owner, per submitter, per workspace, per
 * this window (lib/rateLimit.ts's fixed window). A member's Add many sends one
 * request per row, so 20 rows were 20 emails to each owner; the Queue lists
 * every waiting post. A skipped email is not an error, and a limiter that
 * fails lets the email go (consumeFixedWindow fails open).
 */
export const APPROVAL_EMAIL_WINDOW_MS = 10 * 60 * 1000;

/** The post this email is about; see notifyOwnersOfApprovalRequest's `held`. */
interface HeldPost {
  feedPostJobId: string;
  seriesId?: string;
}

/**
 * R74: does this member have a post in this workspace, held within the email
 * window, still waiting for approval besides the one just held? Only then does a taken slot mean the
 * owner already has something to open the Queue for: post A emailed at 10:01
 * and approved at 10:03 left nothing to look at, so post B at 10:06 is
 * emailed. The held post's Story half and the rest of its series are the
 * same request, not another post. A failed read answers false, so the email
 * goes (fail open, as the limiter).
 */
async function hasOtherPostWaiting(workspaceId: string, submitterId: string, held: HeldPost): Promise<boolean> {
  try {
    const other = await prisma.postJob.findFirst({
      where: {
        ...AWAITING_APPROVAL,
        // Only a post held inside the email window is part of the burst the
        // earlier email announced; one the owner has left undecided for days
        // must not silence the next email (R74 review).
        submittedForApprovalAt: { gte: new Date(Date.now() - APPROVAL_EMAIL_WINDOW_MS) },
        workspaceId,
        userId: submitterId,
        // Each NULL-able column says "or NULL" itself: SQL's <> never matches NULL.
        AND: [
          { id: { not: held.feedPostJobId } },
          { OR: [{ storyOfPostJobId: null }, { storyOfPostJobId: { not: held.feedPostJobId } }] },
          ...(held.seriesId ? [{ OR: [{ seriesId: null }, { seriesId: { not: held.seriesId } }] }] : []),
        ],
      },
      select: { id: true },
    });
    return other !== null;
  } catch (error) {
    logger.warn("[Notifications] Could not check for other posts waiting for approval; sending", { error, workspaceId });
    return false;
  }
}

/**
 * Sends one owner's email if their slot is free, or (R74) if it is taken but
 * nothing else of this member's is still waiting (`othersWaiting`). Only an
 * email that went keeps the slot (R73 review): sendEmail answers false when
 * Resend refuses or fails, and then, as after a throw, the slot this call took
 * is given back (releaseOnceADayKey), so the member's next post tells the
 * owner instead of 10 silent minutes.
 */
async function sendWithinWindow(
  ownerId: string,
  workspaceId: string,
  submitterId: string,
  othersWaiting: () => Promise<boolean>,
  send: () => Promise<boolean>,
): Promise<void> {
  const slot = rateLimitWindow(ownerId, `approval-requested-email/${workspaceId}/${submitterId}`, APPROVAL_EMAIL_WINDOW_MS);
  const claim = await consumeFixedWindow({ key: slot.key, limit: 1, resetAt: slot.resetAt });
  if (!claim.allowed && (await othersWaiting())) return;
  let sent = false;
  try {
    sent = await send();
  } finally {
    if (claim.allowed && !sent) await releaseOnceADayKey(slot.key);
  }
}

/**
 * Tell every OWNER of the workspace that a member's post is waiting for their
 * approval (2026-11-01 audit — `buildApprovalRequestedEmail` existed but was
 * never sent, so owners had no idea anything was waiting). Called whenever a
 * post BECOMES pending: the create-time hold, a publish-route submission, and
 * an edit that re-holds a scheduled post.
 *
 * Always sends — `User.notifyOnPostComplete` is about publish OUTCOMES, not
 * review requests. Never emails the submitter. Never throws: a lookup or mail
 * failure is logged and swallowed, because the submission is already
 * committed and must not fail over a notification.
 *
 * R73: at most one email per owner, per submitter, per workspace, per
 * APPROVAL_EMAIL_WINDOW_MS, kept only by an email that went (sendWithinWindow);
 * R74: a taken slot skips only while another post of the submitter waits.
 */
export async function notifyOwnersOfApprovalRequest(params: {
  workspaceId: string;
  workspaceName: string;
  submitter: { id: string; name: string | null; email: string };
  caption: string;
  /**
   * 2026-11-01 audit (M1): the per-platform texts that will publish with the
   * post (`resolvePlatformCaptions`), or `null` for none. Required so a caller
   * can't forget them - the owner approves what goes out, not just the base
   * caption.
   */
  platformCaptions: Partial<Record<Platform, string>> | null;
  /** A held repeating post (brief 11): the one email says how many posts and when. */
  series?: { count: number; first: Date; last: Date };
  /** A held Feed and Story post (Q1): the platforms its Story job goes to. */
  alsoAsStory?: readonly Platform[];
  /**
   * R74: the post just held, so a taken slot can tell it from another waiting
   * post. `feedPostJobId` is the pair's feed post (`storyOfPostJobId ?? id`);
   * `seriesId` only for a series held in this one call.
   */
  held: HeldPost;
}): Promise<void> {
  try {
    const owners = await prisma.workspaceMember.findMany({
      where: { workspaceId: params.workspaceId, role: "owner", userId: { not: params.submitter.id } },
      select: { user: { select: { id: true, email: true, timeZone: true } } },
    });
    if (owners.length === 0) return;

    // Every reader is an owner: the one person label gives the name, else the
    // full address, as the Team card and the posts' "by" show it to owners
    // (R15-new-customer L3).
    const submitterName = personLabel(params.submitter, true);
    // One email per owner: a repeating post's days are shown in each owner's own zone (F4).
    const emailFor = (timeZone: string | null) =>
      buildApprovalRequestedEmail({
        submitterName,
        workspaceId: params.workspaceId,
        workspaceName: params.workspaceName,
        caption: params.caption,
        platformCaptions: params.platformCaptions,
        timeZone,
        appBaseUrl: process.env.NEXTAUTH_URL ?? null,
        ...(params.series ? { series: params.series } : {}),
        ...(params.alsoAsStory ? { alsoAsStory: params.alsoAsStory } : {}),
      });

    // One read for all owners, and only if some owner's slot is taken.
    let waiting: Promise<boolean> | undefined;
    const othersWaiting = () => (waiting ??= hasOtherPostWaiting(params.workspaceId, params.submitter.id, params.held));

    await Promise.all(
      owners.map((owner) => sendWithinWindow(owner.user.id, params.workspaceId, params.submitter.id, othersWaiting, () => sendEmail(
          { to: owner.user.email, ...emailFor(owner.user.timeZone ?? null) },
          { label: "approval-requested" },
        ))),
    );
  } catch (error) {
    logger.error("[Notifications] Failed to notify owners of an approval request", {
      error,
      workspaceId: params.workspaceId,
    });
  }
}
