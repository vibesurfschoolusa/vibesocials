import { truncateGraphemes } from "@/lib/truncate";
import { emailDateTime } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";

/**
 * Sent to every OWNER of a workspace when the client asks for a change to a
 * post through the review link (src/server/reviewLink.ts). Pure builder
 * (tested); transport is the fail-safe sendEmail().
 *
 * The note is typed by whoever has the link and the caption by the workspace,
 * so every value is escaped in the HTML. The time is shown in each owner's own
 * zone (User.timeZone, F4), or in UTC, labelled, when it is not known yet.
 */

/** Minimal HTML-entity escaper (same table as clientUploadEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CAPTION_PREVIEW_CHARS = 100;

function formatWhen(date: Date | null, timeZone: string | null): string {
  if (!date) return "No time set";
  return emailDateTime(date, timeZone);
}

/** One post the client asked to change. */
export type ChangeRequestItem = {
  scheduledFor: Date | null;
  caption: string;
  note: string;
  /**
   * F6: the request also pulled back the post's Story (a Feed and Story post
   * is two jobs), so the email speaks of both. Absent: one post, as before.
   */
  withStory?: boolean;
};

/** Most posts one email lists; the rest are counted. */
export const CHANGE_EMAIL_POSTS_LISTED = 10;

function captionStart(caption: string): string {
  // R22 client-journey L4: whole characters (graphemes), and "…" when cut.
  const cut = truncateGraphemes(caption, CAPTION_PREVIEW_CHARS);
  return cut === caption ? cut : `${cut}…`;
}

function listedPost(post: ChangeRequestItem, timeZone: string | null): string {
  return [
    `<li style="margin:12px 0">`,
    `<strong>When:</strong> ${escapeHtml(formatWhen(post.scheduledFor, timeZone))}${post.withStory ? " (the post and its Story)" : ""}<br>`,
    `<strong>Caption:</strong> ${escapeHtml(captionStart(post.caption))}<br>`,
    `<strong>Your client wrote:</strong> <span style="white-space:pre-wrap">${escapeHtml(post.note)}</span>`,
    `</li>`,
  ].join("");
}

/**
 * R124-F: an owner gets at most one of these per link per 10 minutes
 * (server/reviewLink.ts, ownerEmailWindow.ts). It names every post still
 * waiting on a change the client asked for, newest first, so the requests
 * made while the window was used are in the next one. One post reads as it
 * always did.
 */
export function buildClientChangeRequestEmail(params: {
  /** The link opens this workspace through /go (F4). */
  workspaceId: string;
  workspaceName: string;
  /** The recipient owner's User.timeZone; null shows UTC, labelled. */
  timeZone: string | null;
  /** Newest first; at least one. */
  posts: readonly ChangeRequestItem[];
  /** There were more posts waiting than were read: the count is a floor. */
  more?: boolean;
  /** NEXTAUTH_URL; empty gives a relative link. */
  appUrl: string;
}): { subject: string; html: string } {
  const queueUrl = workspaceLink(params.workspaceId, "/queue", params.appUrl);
  const workspace = escapeHtml(params.workspaceName);
  const footer = [
    `<p><a href="${escapeHtml(queueUrl)}">Open the Queue</a> to see every post your client asked to change.</p>`,
    `<p>You get at most one of these emails every 10 minutes, so the Queue may show more than this one names.</p>`,
    `<p>— Vibe Socials</p>`,
  ];

  if (params.posts.length === 1 && !params.more) {
    const [post] = params.posts;
    return {
      subject: `${params.workspaceName}: your client asked for a change`,
      html: [
        post.withStory
          ? `<p>Your client asked for a change to a post and its Story in <strong>${workspace}</strong>. Both are out of the schedule and will not go out until you schedule them again.</p>`
          : `<p>Your client asked for a change to a post in <strong>${workspace}</strong>. It is out of the schedule and will not go out until you schedule it again.</p>`,
        `<p><strong>When:</strong> ${escapeHtml(formatWhen(post.scheduledFor, params.timeZone))}</p>`,
        `<p><strong>Caption:</strong> ${escapeHtml(captionStart(post.caption))}</p>`,
        `<p><strong>Your client wrote:</strong></p>`,
        `<p style="white-space:pre-wrap">${escapeHtml(post.note)}</p>`,
        ...footer,
      ].join("\n"),
    };
  }

  const count = `${params.more ? "at least " : ""}${params.posts.length} posts`;
  const listed = params.posts.slice(0, CHANGE_EMAIL_POSTS_LISTED);
  const rest = params.posts.length - listed.length;
  return {
    subject: `${params.workspaceName}: your client asked for changes to ${count}`,
    html: [
      `<p>Your client asked for changes to ${count} in <strong>${workspace}</strong>. They are out of the schedule and will not go out until you schedule them again.</p>`,
      `<ul style="margin:12px 0;padding-left:20px">${listed.map((post) => listedPost(post, params.timeZone)).join("")}</ul>`,
      ...(rest > 0 ? [`<p>And ${params.more ? "at least " : ""}${rest} more: open the Queue to see them.</p>`] : []),
      ...footer,
    ].join("\n"),
  };
}
