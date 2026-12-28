import type { SocialConnection } from "@prisma/client";

import { prisma } from "@/lib/db";
import type { ListingProblem } from "@/lib/listingMetrics";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { classifyGoogleFailure, flagIfTokenRejected, withGoogleTokenRetry } from "@/server/googleFailure";
import { fetchFirstReviewsPage, savedLocationName, type GoogleReview } from "@/server/googleReviews";
import { ACCOUNTS_AT_ONCE, CONNECTION_KINDS } from "@/server/listingNumbers";
import { refreshConnectionToken } from "@/server/platforms/connectionRefresh";
import { resolveGbpLocationName } from "@/server/platforms/gbpLocation";
import { refreshGoogleToken, refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { budgetedTimeout } from "@/server/platforms/publishBudget";

/**
 * How many Google reviews are new, at the workspace's saved location, read from
 * Google each time (as listingNumbers.ts reads the listing's numbers). Nothing
 * is stored: Google's policy limits what may be. Logs never name the location,
 * a reviewer or a review.
 */

/** The longest a caller waits: the token refresh, a store code's lookup and the reviews together. */
export const NEW_REVIEWS_BUDGET_MS = 10_000;

/** One limit per workspace for every caller together, as LISTING_READS_PER_WINDOW. */
const READS_PER_WINDOW = 60;
const READS_WINDOW_MS = 10 * 60_000;

/** From `start` up to, not including, `end`. */
export interface ReviewWindow {
  start: Date;
  end: Date;
}

export interface NewReviewCount {
  count: number;
  /** Google may have more in this window than the one page read. */
  atLeast: boolean;
}

export type NewReviewCounts =
  /** No Google Business Profile connected, or no location chosen. */
  | { state: "none" }
  | { state: "problem"; problem: ListingProblem }
  /** One count for each window, in order; `title` is the location's saved name. */
  | { state: "read"; title: string | null; counts: NewReviewCount[] };

/** The one counting rule, for the Monday email too: the reviews of `reviews` (newest first) written in the window. */
export function countIn(reviews: readonly GoogleReview[], hasMore: boolean, { start, end }: ReviewWindow): NewReviewCount {
  const count = reviews.filter((review) => {
    const written = Date.parse(review.createTime);
    return written >= start.getTime() && written < end.getTime();
  }).length;
  // The page is ordered by updateTime, never before createTime: once it reaches
  // back past the start, no review left out can have been written in the window.
  const reachesBack = Math.min(...reviews.map((review) => Date.parse(review.updateTime))) < start.getTime();
  return { count, atLeast: hasMore && !reachesBack };
}

/**
 * The counts of `windows`, from one page of the newest reviews. Whatever goes
 * wrong at Google comes back as a `problem`; only our own database can make
 * this throw.
 */
export async function readNewReviewCounts(
  workspaceId: string,
  windows: readonly ReviewWindow[],
): Promise<NewReviewCounts> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform: "google_business_profile" } },
  });
  const locationName = connection ? savedLocationName(connection.metadata) : null;
  if (!connection || !locationName) return { state: "none" };
  // Flagged already: Google would refuse, and Settings asks for the reconnect.
  if (connection.needsReconnect || !connection.accessToken) return { state: "problem", problem: "connection" };

  const limit = await checkRateLimit({
    userId: `workspace:${workspaceId}`,
    route: "google-new-reviews",
    limit: READS_PER_WINDOW,
    windowMs: READS_WINDOW_MS,
  });
  if (!limit.allowed) {
    logger.warn("[new-reviews] A workspace reached its limit of reads; Google wasn't asked", { workspaceId });
    return { state: "problem", problem: "try-later" };
  }

  const deadline = Date.now() + NEW_REVIEWS_BUDGET_MS;
  const renew = (row: SocialConnection) =>
    refreshConnectionToken(row, (current) => refreshGoogleToken(current, { deadline }), { deadline });
  // The row whose token Google was sent: a refusal flags that one.
  let used = connection;
  try {
    used = await refreshGoogleTokenEarly(connection, renew);
    const { reviews, hasMore } = await withGoogleTokenRetry(used, renew, async (row) => {
      used = row;
      const accessToken = row.accessToken ?? "";
      // Here, not in fetchFirstReviewsPage: only this lookup keeps to the deadline.
      const resolved = await resolveGbpLocationName(accessToken, locationName, deadline, undefined, ACCOUNTS_AT_ONCE);
      return fetchFirstReviewsPage(accessToken, resolved, {
        newestFirst: true,
        timeoutMs: budgetedTimeout(NEW_REVIEWS_BUDGET_MS, deadline),
      });
    });
    const { locationTitle } = connection.metadata as { locationTitle?: unknown };
    const title = typeof locationTitle === "string" && locationTitle.trim() ? locationTitle.trim() : null;
    return { state: "read", title, counts: windows.map((window) => countIn(reviews, hasMore, window)) };
  } catch (error) {
    const kind = classifyGoogleFailure(await flagIfTokenRejected(error, used), "new reviews");
    return { state: "problem", problem: CONNECTION_KINDS.has(kind) ? "connection" : "try-later" };
  }
}
