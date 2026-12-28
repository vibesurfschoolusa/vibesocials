import type { SocialConnection } from "@prisma/client";

import { prisma } from "@/lib/db";
import type { ListingProblem } from "@/lib/listingMetrics";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { classifyGoogleFailure, flagIfTokenRejected, withGoogleTokenRetry, type GoogleFailureKind } from "@/server/googleFailure";
import { fetchFirstReviewsPage, savedLocationName, type GoogleReview, type ReviewsReader } from "@/server/googleReviews";
import { CONNECTION_KINDS } from "@/server/listingNumbers";
import { refreshConnectionToken } from "@/server/platforms/connectionRefresh";
import { refreshGoogleToken, refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { budgetedTimeout } from "@/server/platforms/publishBudget";
import { readWatchedReviews, type WatchedLocation } from "@/server/watchedReviews";

/**
 * The newest Google reviews at the locations a workspace watches, and how many
 * are new: for the Monday email and "Ask for a review", so the two never
 * disagree. Read from Google each time and never stored: Google's policy limits
 * what may be. Logs never name the location, a reviewer or a review.
 */

/** The longest the reviews may take: the token refresh, the location list and the reviews together. */
export const WATCHED_REVIEWS_BUDGET_MS = 20_000;
/** The longest any one request may take: a slow location list still leaves time for the reviews. */
const REQUEST_LIMIT_MS = 10_000;
/** Requests end this much earlier, so one slow location is left out instead of losing the others. */
const SETTLE_MS = 500;

/** How often a workspace's "Ask for a review" pages may ask Google, all its people together. */
const READS_PER_WINDOW = 60;
const READS_WINDOW_MS = 10 * 60_000;

/** From `start` up to, not including, `end`. */
export interface ReviewWindow {
  start: Date;
  end: Date;
}

export interface NewReviewCount {
  count: number;
  /** Google may have more in this window than was read. */
  atLeast: boolean;
}

export interface NewestReviews {
  reviews: GoogleReview[];
  hasMore: boolean;
}

type NotRead =
  /** No Google Business Profile connected, or no location to read. */
  | { state: "none" }
  | { state: "problem"; problem: ListingProblem };

export type WatchedNewestReviews =
  | NotRead
  | {
      state: "read";
      /** At least one. */
      locations: WatchedLocation<NewestReviews>[];
      /** Locations that couldn't be read: not counted, never a zero. */
      failed: number;
      /** Locations past the limit of one read: not checked. */
      omitted: number;
    };

export type NewReviewCountAnswer = NotRead | ({ state: "read" } & NewReviewCount);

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

/** One count over several locations: "or more" as soon as one of them is. */
export function addUp(counts: readonly NewReviewCount[]): NewReviewCount {
  return { count: counts.reduce((sum, each) => sum + each.count, 0), atLeast: counts.some((each) => each.atLeast) };
}

const problemOf = (kind: GoogleFailureKind): ListingProblem => (CONNECTION_KINDS.has(kind) ? "connection" : "try-later");

/**
 * The newest reviews at each watched location for an owner, at the saved one
 * for a member. Whatever goes wrong at Google comes back as a `problem`; only
 * our own database can make this throw. `where` names the caller in the log.
 */
export async function readNewestReviews(workspaceId: string, role: ReviewsReader, where: string): Promise<WatchedNewestReviews> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform: "google_business_profile" } },
  });
  if (!connection) return { state: "none" };
  if (role === "member" && !savedLocationName(connection.metadata)) return { state: "none" };
  // Flagged already: Google would refuse, and Settings asks for the reconnect.
  if (connection.needsReconnect || !connection.accessToken) return { state: "problem", problem: "connection" };

  // The location list can be many requests one after another, so the whole read has a limit too.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<WatchedNewestReviews>((resolve) => {
    timer = setTimeout(() => resolve({ state: "problem", problem: "try-later" }), WATCHED_REVIEWS_BUDGET_MS);
  });
  try {
    return await Promise.race([askGoogle(connection, role, where), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function askGoogle(connection: SocialConnection, role: ReviewsReader, where: string): Promise<WatchedNewestReviews> {
  const deadline = Date.now() + WATCHED_REVIEWS_BUDGET_MS - SETTLE_MS;
  const renew = (row: SocialConnection) => {
    const limit = { deadline: Math.min(deadline, Date.now() + REQUEST_LIMIT_MS) };
    return refreshConnectionToken(row, (current) => refreshGoogleToken(current, limit), limit);
  };
  // The row whose token Google was sent: a refusal flags that one.
  let used = connection;
  try {
    used = await refreshGoogleTokenEarly(connection, renew);
    const answer = await withGoogleTokenRetry(used, renew, (row) => {
      used = row;
      return readWatchedReviews({
        row,
        role,
        where,
        readPage: (accessToken, locationName) =>
          fetchFirstReviewsPage(accessToken, locationName, {
            newestFirst: true,
            timeoutMs: budgetedTimeout(REQUEST_LIMIT_MS, deadline),
          }),
        limit: { deadline, timeoutMs: REQUEST_LIMIT_MS },
      });
    });
    if (!answer.ok) return { state: "problem", problem: problemOf(answer.kind) };
    const { locations, failures, omitted } = answer;
    if (locations.length === 0) {
      if (failures.length === 0) return { state: "none" };
      const lost = failures.every((kind) => problemOf(kind) === "connection");
      return { state: "problem", problem: lost ? "connection" : "try-later" };
    }
    return { state: "read", locations, failed: failures.length, omitted };
  } catch (error) {
    const kind = classifyGoogleFailure(await flagIfTokenRejected(error, used), where);
    return { state: "problem", problem: problemOf(kind) };
  }
}

/** For "Ask for a review": the new reviews in `window`, "or more" when a location wasn't read. */
export async function readNewReviewCount(
  workspaceId: string,
  role: ReviewsReader,
  window: ReviewWindow,
): Promise<NewReviewCountAnswer> {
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
  const read = await readNewestReviews(workspaceId, role, "new reviews");
  if (read.state !== "read") return read;
  const { count, atLeast } = addUp(read.locations.map(({ page }) => countIn(page.reviews, page.hasMore, window)));
  return { state: "read", count, atLeast: atLeast || read.failed > 0 || read.omitted > 0 };
}
