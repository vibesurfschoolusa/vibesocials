import type { Platform } from "@prisma/client";

import { altTextDetails, AWAITING_APPROVAL } from "@/lib/approval";
import { prisma } from "@/lib/db";
import { googleOptionsToApprove, googlePostDetails } from "@/lib/googlePostOptions";
import { logger } from "@/lib/logger";
import { personLabel } from "@/lib/usageLimits";
import { buildApprovalRequestedEmail } from "@/server/notifications/approvalEmail";
import { sendEmail } from "@/server/notifications/email";
import { OWNER_EMAIL_WINDOW_MS, sendWithinWindow } from "@/server/notifications/ownerEmailWindow";
import type { GoogleBusinessPostMetadata } from "@/server/platforms/types";

/**
 * R73: at most one approval email per owner, per submitter, per workspace, per
 * this window (ownerEmailWindow.ts). A member's Add many sends one request per
 * row, so 20 rows were 20 emails to each owner; the Queue lists every waiting
 * post. A skipped email is not an error, and a limiter that fails lets the
 * email go (consumeFixedWindow fails open).
 */
export const APPROVAL_EMAIL_WINDOW_MS = OWNER_EMAIL_WINDOW_MS;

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

/** Minimal HTML-entity escaper (same table as approvalEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Red team follow-up 2026-12-24: what publishes with the held post besides its
 * text: where a Google button goes, the event or offer, and the photos'
 * descriptions. Read from the post, so every caller's email has it. Addresses
 * are text, to be read before anyone clicks. "" when the post has none; a failed
 * read says to look in the Queue instead of holding back the email.
 */
async function publishDetailsHtml(workspaceId: string, postJobId: string): Promise<string> {
  const photo = { select: { mimeType: true, altText: true } };
  try {
    const job = await prisma.postJob.findUnique({
      where: { id: postJobId, workspaceId },
      select: {
        publishMetadata: true,
        mediaItem: photo,
        media: { orderBy: { position: "asc" }, select: { mediaItem: photo } },
        workspace: {
          select: { googleButtonType: true, googleButtonUrl: true, companyWebsite: true, trackWebsiteLinks: true },
        },
      },
    });
    if (!job) return "";
    const snapshot = job.publishMetadata as {
      targetPlatforms?: string[];
      googleBusinessProfile?: GoogleBusinessPostMetadata;
    } | null;
    const google = googleOptionsToApprove(snapshot, job.mediaItem?.mimeType, job.workspace);
    const photos = job.media.length > 0 ? job.media.map((row) => row.mediaItem) : job.mediaItem ? [job.mediaItem] : [];
    const details = [...googlePostDetails(google), ...altTextDetails(photos)];
    if (details.length === 0) return "";
    const items = details.map(
      ({ label, text }) =>
        `<li style="margin:6px 0;white-space:pre-wrap"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(text)}</li>`,
    );
    return `<p><strong>Also in this post</strong></p>\n<ul style="margin:12px 0;padding-left:20px">${items.join("")}</ul>`;
  } catch (error) {
    logger.warn("[Notifications] Could not read what else a post waiting for approval publishes", { error, workspaceId });
    return "<p>Check its links and photo descriptions in the Queue before you approve it.</p>";
  }
}

/** `block` before the email's promise to wait, or at the end if that line ever changes. */
function withDetails(html: string, block: string): string {
  if (!block) return html;
  const at = html.indexOf("<p>It will not publish until you approve it.</p>");
  return at === -1 ? `${html}\n${block}` : `${html.slice(0, at)}${block}\n${html.slice(at)}`;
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

    // One read for all owners, and only if some owner is emailed.
    let details: Promise<string> | undefined;
    const send = async (owner: (typeof owners)[number]) => {
      const { subject, html } = emailFor(owner.user.timeZone ?? null);
      const block = await (details ??= publishDetailsHtml(params.workspaceId, params.held.feedPostJobId));
      return sendEmail({ to: owner.user.email, subject, html: withDetails(html, block) }, { label: "approval-requested" });
    };

    // One read for all owners, and only if some owner's slot is taken.
    let waiting: Promise<boolean> | undefined;
    const othersWaiting = () => (waiting ??= hasOtherPostWaiting(params.workspaceId, params.submitter.id, params.held));

    await Promise.all(
      owners.map((owner) => sendWithinWindow(owner.user.id, `approval-requested-email/${params.workspaceId}/${params.submitter.id}`, othersWaiting, () => send(owner))),
    );
  } catch (error) {
    logger.error("[Notifications] Failed to notify owners of an approval request", {
      error,
      workspaceId: params.workspaceId,
    });
  }
}
