import { STAR_RATINGS, type GoogleReview } from "./types";

/**
 * R79-O: a reply is a PUT that replaces any reply, and the Reviews page loads
 * once, so Post reply sends what the card showed: the reply (null for none)
 * and the review's updateTime. The route reads the review once and answers
 * 409 (REVIEW_REPLIED, REVIEW_CHANGED) with the review as it is now when it
 * has moved on; the card then shows that.
 */
export function replyPinFields(
  review: GoogleReview,
  sentBefore: readonly string[] = [],
): { shownReply: string | null; shownUpdateTime: string; sentBefore?: string[] } {
  const fields = { shownReply: review.reviewReply?.comment ?? null, shownUpdateTime: review.updateTime };
  return sentBefore.length > 0 ? { ...fields, sentBefore: [...sentBefore] } : fields;
}

/** The most lost-answer texts kept per review (the route takes as many). */
const SENT_BEFORE_MAX = 5;

/**
 * R79-O fix round 1: a reply whose answer never came back may be live, so its
 * text goes with the next press (`sentBefore`) and the route takes a current
 * reply equal to it for the person's own. Kept once each, the latest five.
 */
export function sentBeforeAfterLost(list: readonly string[], text: string): string[] {
  const trimmed = text.trim();
  // The latest five TEXTS (a list of whole replies, not a cut of one string).
  const kept = list.filter((sent) => sent !== trimmed).concat(trimmed);
  return kept.length > SENT_BEFORE_MAX ? kept.filter((_, index) => index >= kept.length - SENT_BEFORE_MAX) : kept;
}

/**
 * The two tabs. R79-O fix round 1: the review whose reply was refused because
 * it was answered since (`keptId`) stays under Needs reply with the typed text
 * in its box, until the person closes it.
 */
export function splitByReply(reviews: GoogleReview[], keptId: string | null): { needsReply: GoogleReview[]; replied: GoogleReview[] } {
  const needs = (review: GoogleReview) => !review.reviewReply || review.reviewId === keptId;
  return { needsReply: reviews.filter(needs), replied: reviews.filter((review) => !needs(review)) };
}

const MOVED_ON_CODES: ReadonlySet<unknown> = new Set(["REVIEW_REPLIED", "REVIEW_CHANGED"]);

/** The review as the route read it now; only the fields the card shows. */
export type ReviewNow = Partial<Pick<GoogleReview, "updateTime" | "comment" | "starRating" | "reviewReply">>;

/** The route's "moved on" answer, or null for any other answer. */
export function reviewMovedOn(status: number, body: unknown): { message: string; review: ReviewNow } | null {
  if (status !== 409 || typeof body !== "object" || body === null) return null;
  const { code, error, review } = body as { code?: unknown; error?: unknown; review?: unknown };
  if (!MOVED_ON_CODES.has(code) || typeof error !== "string" || typeof review !== "object" || review === null) return null;
  return { message: error, review: review as ReviewNow };
}

/** The card's review with what the route read now; a field of the wrong shape is not taken. */
export function reviewWithMovedOn(review: GoogleReview, now: ReviewNow): GoogleReview {
  const next = { ...review };
  if (typeof now.updateTime === "string" && now.updateTime) next.updateTime = now.updateTime;
  if (typeof now.comment === "string") next.comment = now.comment;
  if (typeof now.starRating === "string" && now.starRating in STAR_RATINGS) next.starRating = now.starRating;
  const reply = now.reviewReply;
  if (reply && typeof reply.comment === "string") {
    next.reviewReply = { comment: reply.comment, updateTime: typeof reply.updateTime === "string" ? reply.updateTime : "" };
  }
  return next;
}
