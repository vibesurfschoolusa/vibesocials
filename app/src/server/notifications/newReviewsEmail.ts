import { truncateGraphemes } from "@/lib/truncate";
import { emailSettingsLine, workspaceLink } from "@/server/notifications/links";

/**
 * The new Google review email (2026-11-10), sent by the `google-review-alerts`
 * cron to the owners of a workspace whose listing got new reviews. Pure builder
 * (tested); transport is sendEmail(). Same shape as problemDigestEmail.ts.
 */

/** One new review, as the daily check keeps it. */
export interface NewReviewSummary {
  /** Google's enum: "ONE" .. "FIVE", or "STAR_RATING_UNSPECIFIED". */
  starRating: string;
  reviewerName: string;
  comment?: string;
}

/** Reviews listed in full; the rest are counted. */
export const NEW_REVIEWS_SHOWN = 10;
/** Characters of a comment the email quotes. */
export const NEW_REVIEW_COMMENT_CHARS = 300;

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

/** Minimal HTML-entity escaper (same table as problemDigestEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The first `max` characters, then "…" when cut. R59 client-journey-2 L1:
 * counted in whole characters (graphemes), as approvalEmail.ts does, so a
 * flag or a skin-tone emoji at the cut is never split; code points did split them.
 */
export function firstChars(text: string, max: number): string {
  const cut = truncateGraphemes(text, max);
  return cut === text ? text : `${cut}…`;
}

function reviewLine(review: NewReviewSummary): string {
  const stars = STARS[review.starRating];
  const rating = stars ? `${stars} out of 5 stars` : "No star rating";
  const name = review.reviewerName.trim() || "A Google user";
  const comment = review.comment?.trim()
    ? escapeHtml(firstChars(review.comment.trim(), NEW_REVIEW_COMMENT_CHARS))
    : "No written comment.";
  return `<li><strong>${rating}</strong> from ${escapeHtml(name)}<br>${comment}</li>`;
}

/**
 * `count` is how many reviews are new; `reviews` are the excerpts to quote (the
 * first NEW_REVIEWS_SHOWN are shown, the rest of `count` is "and m more"). Null
 * `reviews` is the plain email the send step falls back to when it could not
 * read the reviews again: the count and the link only.
 */
export function buildNewReviewsEmail(params: {
  /** The links open this workspace through /go (F4). */
  workspaceId: string;
  locationTitle: string;
  /** The location's resource name: the link opens Reviews on it (F2). */
  locationName?: string;
  count: number;
  reviews: NewReviewSummary[] | null;
  /** `process.env.NEXTAUTH_URL`. Null renders the email with no link. */
  appBaseUrl: string | null;
}): { subject: string; html: string } {
  const count = params.count;
  // The subject is plain text, not HTML: only line breaks are taken out.
  const title = params.locationTitle.replace(/[\r\n]+/g, " ").trim();
  const headline = `${count} new Google review${count === 1 ? "" : "s"} for ${title}`;

  const reviewsPath = params.locationName
    ? `/reviews?location=${encodeURIComponent(params.locationName)}`
    : "/reviews";
  // Trim a trailing slash so "https://host/" never yields "https://host//reviews".
  const base = params.appBaseUrl ? params.appBaseUrl.replace(/\/+$/, "") : null;
  const linkLine = base
    ? `<p><a href="${escapeHtml(workspaceLink(params.workspaceId, reviewsPath, base))}">Read and reply on the Reviews page</a></p>`
    : `<p>Open Reviews in Vibe Socials to read and reply.</p>`;

  let body: string[];
  if (params.reviews === null) {
    body = [`<p>${escapeHtml(headline)}. Open Reviews to read ${count === 1 ? "it" : "them"}.</p>`];
  } else {
    const shown = params.reviews.slice(0, NEW_REVIEWS_SHOWN).map(reviewLine);
    const more = count - shown.length;
    body = [
      `<p>${escapeHtml(title)} has ${count === 1 ? "a new Google review" : `${count} new Google reviews`}.</p>`,
      `<ul>\n${shown.join("\n")}\n</ul>`,
      ...(more > 0 ? [`<p>and ${more} more</p>`] : []),
    ];
  }

  return {
    subject: headline,
    html: [
      ...body,
      linkLine,
      emailSettingsLine({
        action: 'turn off "Email me when a new Google review arrives"',
        workspaceId: params.workspaceId,
        appBaseUrl: base,
      }),
      `<p>— Vibe Socials</p>`,
    ].join("\n"),
  };
}
