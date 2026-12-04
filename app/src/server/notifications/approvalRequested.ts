import type { Platform } from "@prisma/client";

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

/**
 * Sends one owner's email if their slot is free. Only an email that went keeps
 * the slot (R73 review): sendEmail answers false when Resend refuses or fails,
 * and then, as after a throw, the slot is given back (releaseOnceADayKey), so
 * the member's next post tells the owner instead of 10 silent minutes.
 */
async function sendWithinWindow(ownerId: string, workspaceId: string, submitterId: string, send: () => Promise<boolean>): Promise<void> {
  const slot = rateLimitWindow(ownerId, `approval-requested-email/${workspaceId}/${submitterId}`, APPROVAL_EMAIL_WINDOW_MS);
  const claim = await consumeFixedWindow({ key: slot.key, limit: 1, resetAt: slot.resetAt });
  if (!claim.allowed) return;
  let sent = false;
  try {
    sent = await send();
  } finally {
    if (!sent) await releaseOnceADayKey(slot.key);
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
 * APPROVAL_EMAIL_WINDOW_MS, kept only by an email that went (sendWithinWindow).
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

    await Promise.all(
      owners.map((owner) => sendWithinWindow(owner.user.id, params.workspaceId, params.submitter.id, () => sendEmail(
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
