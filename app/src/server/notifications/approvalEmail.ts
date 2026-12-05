import type { Platform } from "@prisma/client";

import { PLATFORM_CAPTIONS_HEADING, platformCaptionEntries, platformLabel } from "@/lib/platforms";
import { RETRIED_ON_ITS_OWN_TEXT } from "@/lib/composerSubmitOutcome";
import { truncateGraphemes } from "@/lib/truncate";
import { emailDate, emailDateTime } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";

/**
 * Approval workflow emails (2026-07-26 plan, Task 3). Pure builders — the
 * transport is the fail-safe sendEmail(). Same conventions as
 * reconnectEmail.ts: local HTML escaper, NEXTAUTH_URL-derived base with a
 * trailing-slash trim, and a linkless fallback when no base URL is configured.
 */

/** Minimal HTML-entity escaper (same table as postOutcomeEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A workspace name on one line, safe for a subject header. */
function subjectText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function normalizeBase(appBaseUrl: string | null): string | null {
  return appBaseUrl ? appBaseUrl.replace(/\/+$/, "") : null;
}

/** Characters of the base caption the approval emails quote. */
const CAPTION_PREVIEW_CHARS = 240;

/**
 * Short, safe preview of a caption for an email body. R22 client-journey L2:
 * counted in whole characters (graphemes), so an emoji is never split.
 */
function captionBlock(caption: string): string {
  const trimmed = caption.trim();
  const cut = truncateGraphemes(trimmed, CAPTION_PREVIEW_CHARS);
  const shown = cut === trimmed ? trimmed : `${cut}…`;
  return `<blockquote style="margin:12px 0;padding-left:12px;border-left:3px solid #ddd">${escapeHtml(
    shown,
  )}</blockquote>`;
}

/**
 * 2026-11-01 audit (M1): the per-platform texts that replace the base caption
 * on their platforms. They are what is being approved, so each is shown in
 * full (unlike the base caption's 240-character preview) and HTML-escaped.
 * Empty string when the post has none.
 */
function platformCaptionsBlock(
  platformCaptions: Partial<Record<Platform, string>> | null | undefined,
): string {
  const entries = platformCaptionEntries(platformCaptions);
  if (entries.length === 0) return "";
  const items = entries.map(
    (entry) =>
      `<li style="margin:6px 0;white-space:pre-wrap"><strong>${escapeHtml(entry.label)}:</strong> ${escapeHtml(
        entry.text,
      )}</li>`,
  );
  return [
    `<p><strong>${PLATFORM_CAPTIONS_HEADING}</strong> — these replace the caption above on their platforms:</p>`,
    `<ul style="margin:12px 0;padding-left:20px">${items.join("")}</ul>`,
  ].join("\n");
}

/** The line a held series adds, its days in the owner's zone (F4); empty for a single post. */
function seriesLine(
  series: { count: number; first: Date; last: Date } | undefined,
  timeZone: string | null | undefined,
): string {
  if (!series) return "";
  return `<p>This post repeats: ${series.count} posts from ${escapeHtml(
    emailDate(series.first, timeZone),
  )} to ${escapeHtml(emailDate(series.last, timeZone))}. Each one needs its own approval in the Queue.</p>`;
}

/** "Instagram and Facebook Page", HTML-escaped. */
function storyPlatformNames(platforms: readonly Platform[]): string {
  return escapeHtml(platforms.map((platform) => platformLabel(platform)).join(" and "));
}

/**
 * The line a held Feed and Story post adds (Q1). R3-client-journey M1: the
 * Queue shows the pair as one card and one decision takes both halves, so the
 * owner is told that. Empty without one.
 */
function alsoAsStoryLine(platforms: readonly Platform[] | undefined): string {
  if (!platforms || platforms.length === 0) return "";
  return `<p>This post also goes out as a Story on ${storyPlatformNames(
    platforms,
  )}. Approving or rejecting the post decides the Story too.</p>`;
}

/** The decision email's line for the Story the same decision took (R3-client-journey M1). */
function decidedStoryLine(approved: boolean, platforms: readonly Platform[] | undefined): string {
  if (!platforms || platforms.length === 0) return "";
  const names = storyPlatformNames(platforms);
  return approved
    ? `<p>Its Story on ${names} was approved too.</p>`
    : `<p>Its Story on ${names} will not be published either.</p>`;
}

/** Sent to every workspace OWNER when a member submits a post for approval. */
export function buildApprovalRequestedEmail(params: {
  submitterName: string;
  /** Links open this workspace through /go (F4). */
  workspaceId: string;
  workspaceName: string;
  caption: string;
  /** The recipient owner's User.timeZone; null shows the series days in UTC, labelled. */
  timeZone: string | null;
  /** Per-platform overrides that will publish with the post; omit/null/empty for none. */
  platformCaptions?: Partial<Record<Platform, string>> | null;
  /** `process.env.NEXTAUTH_URL`. Omit/null to render the email with no link. */
  appBaseUrl: string | null;
  /** A held repeating post (brief 11): how many posts, and the first and last times. */
  series?: { count: number; first: Date; last: Date };
  /** A held Feed and Story post (Q1): the platforms its Story job goes to. */
  alsoAsStory?: readonly Platform[];
}): { subject: string; html: string } {
  const submitter = escapeHtml(params.submitterName);
  const workspace = escapeHtml(params.workspaceName);
  const base = normalizeBase(params.appBaseUrl);
  // R73: an owner gets one of these per member per 10 minutes
  // (approvalRequested.ts), so it says more may be waiting and the Queue has them all.
  const cta = base
    ? `<p><a href="${escapeHtml(workspaceLink(params.workspaceId, "/queue", base))}">Open the Queue</a> to see every post waiting for you.</p>`
    : `<p>Open the Queue to see every post waiting for you.</p>`;

  return {
    subject: `A post needs your approval in ${params.workspaceName}`,
    html: [
      `<p>${submitter} has a post waiting for your approval in <strong>${workspace}</strong>, and may have more.</p>`,
      captionBlock(params.caption),
      platformCaptionsBlock(params.platformCaptions),
      seriesLine(params.series, params.timeZone),
      alsoAsStoryLine(params.alsoAsStory),
      `<p>It will not publish until you approve it.</p>`,
      cta,
      `<p>— Vibe Socials</p>`,
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };
}

/** R26 LL3 follow-up: Activity can show it publishing until the stuck-job reconciler fails it. */
const START_UNCONFIRMED_LEAD =
  "Approved, but publishing didn't start as it should, and the post may still go out. In Activity it can show as publishing for about two hours, sometimes a little longer, before it shows as failed.";
const START_UNCONFIRMED_TEXT = `${START_UNCONFIRMED_LEAD} Don't retry it until it shows as failed; then retry it there.`;
/**
 * R28 publishing L2 + R29 publishing L1: a post with no results is still
 * in_progress with none, so the scanner's requeue sends it again by itself;
 * if that fails, its card says what to do next.
 */
const START_UNCONFIRMED_NO_RESULTS_TEXT = `Approved, but publishing didn't start as it should. ${RETRIED_ON_ITS_OWN_TEXT}`;

/** Sent to the submitting member once an owner approves or rejects. */
export function buildApprovalDecisionEmail(params: {
  approved: boolean;
  /** Links open this workspace through /go (F4). */
  workspaceId: string;
  workspaceName: string;
  caption: string;
  /** The post's scheduled time when approval scheduled it, else null. */
  scheduledFor: string | null;
  /** The submitter's User.timeZone; null shows the time in UTC, labelled. */
  timeZone: string | null;
  appBaseUrl: string | null;
  /** A Feed and Story post whose Story this decision took too: the Story's platforms. */
  alsoAsStory?: readonly Platform[];
  /**
   * R9-client-journey L3: approved to publish now, then nothing went out: why,
   * as a sentence. Replaces "publishing now".
   */
  notSent?: string;
  /**
   * R26 LL3 follow-up: approved to publish now, the hand-off failed and the
   * post couldn't be marked failed, so it shows as publishing for about two
   * hours and may still go out. Replaces "publishing now"; `notSent` is unset.
   */
  startUnconfirmed?: boolean;
  /**
   * R28 publishing L2: with `startUnconfirmed`, the post has no results yet,
   * so once it shows as failed its card offers Send again, not Retry.
   */
  withoutResults?: boolean;
  /** R29 publishing L2: a Feed and Story card whose start failed: what became of the other half. */
  otherHalfNote?: string;
  /**
   * Review of R29 L2: the other half's marking threw, so it may still go out;
   * the subject then never says nothing was sent.
   */
  otherHalfMayHaveStarted?: boolean;
  /**
   * R61 publishing-flow L1: approved to publish now, one half of a Feed and
   * Story post went and the other was not sent. `sent` is the half that went;
   * `notSentNote` is the member's "Its <half> was not sent: …". Replaces
   * "publishing now", which would also claim the half that wasn't sent.
   */
  halfSent?: { sent: "feed" | "story"; notSentNote: string };
}): { subject: string; html: string } {
  const workspace = escapeHtml(params.workspaceName);
  const storyLine = decidedStoryLine(params.approved, params.alsoAsStory);
  const base = normalizeBase(params.appBaseUrl);

  if (!params.approved) {
    // R26 LL3: a rejected post is cancelled, so the Queue no longer lists it;
    // the link starts a new version on Create, and Activity still shows it.
    const cta = base
      ? `<p><a href="${escapeHtml(workspaceLink(params.workspaceId, "/posts/new", base))}">Create a new version</a></p>\n<p>You can still find this post in Activity.</p>`
      : `<p>Open Create in Vibe Socials to start a new version. You can still find this post in Activity.</p>`;
    return {
      // R2-pages L5: the subject names the workspace, for a member of several.
      subject: `Your post in ${subjectText(params.workspaceName)} wasn't approved`,
      html: [
        `<p>An owner of <strong>${workspace}</strong> reviewed your post and it will not be published.</p>`,
        captionBlock(params.caption),
        storyLine,
        // R96-O item 3: the rejected post is cancelled, so its files go 30 days after they were last added to a post.
        `<p>Ask them what to change, then submit a new version. Any photos or videos it used stay in Media until 30 days after they were last added to a post.</p>`,
        cta,
        `<p>— Vibe Socials</p>`,
      ]
        .filter((part) => part !== "")
        .join("\n"),
    };
  }

  const outcome = params.notSent
    ? `<p>Approved, but nothing was sent: ${escapeHtml(params.notSent)}</p>`
    : params.startUnconfirmed
    ? `<p>${escapeHtml(params.withoutResults ? START_UNCONFIRMED_NO_RESULTS_TEXT : START_UNCONFIRMED_TEXT)}</p>`
    : params.scheduledFor
    ? `<p>It is approved and <strong>scheduled</strong> for ${escapeHtml(
        emailDateTime(new Date(params.scheduledFor), params.timeZone),
      )}.</p>`
    : params.halfSent
    ? `<p>It is approved. Its ${params.halfSent.sent === "story" ? "Story" : "feed post"} is being sent; ${escapeHtml(
        params.halfSent.notSentNote.charAt(0).toLowerCase() + params.halfSent.notSentNote.slice(1),
      )}</p>`
    : `<p>It is approved and <strong>publishing now</strong>.</p>`;
  const cta = base
    ? `<p><a href="${escapeHtml(workspaceLink(params.workspaceId, "/activity", base))}">Track it in Activity</a></p>`
    : `<p>Track it in Activity.</p>`;

  return {
    subject: `Your post in ${subjectText(params.workspaceName)} was approved${
      params.notSent && !params.otherHalfMayHaveStarted
        ? ", but nothing was sent"
        : params.startUnconfirmed || params.notSent
          ? ", but publishing may not have started"
          : ""
    }`,
    html: [
      `<p>An owner of <strong>${workspace}</strong> approved your post.</p>`,
      captionBlock(params.caption),
      outcome,
      storyLine,
      params.otherHalfNote ? `<p>${escapeHtml(params.otherHalfNote)}</p>` : "",
      cta,
      `<p>— Vibe Socials</p>`,
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };
}
