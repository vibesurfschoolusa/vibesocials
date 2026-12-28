import { zonedWallTimeToUtc } from "@/lib/autoFill";
import { countPostsOnce } from "@/lib/countOnce";
import { prisma } from "@/lib/db";
import { lastCountedListingDay, shiftDay, type ListingMetricRow, type ListingProblem } from "@/lib/listingMetrics";
import { reviewsNeedingReply } from "@/lib/needsYou";
import { listingMetricsRange, readListingNumbers } from "@/server/listingNumbers";
import {
  addUp,
  countIn,
  readNewestReviews,
  type NewestReviews,
  type NewReviewCount,
  type ReviewWindow,
} from "@/server/newReviewCounts";

export { WATCHED_REVIEWS_BUDGET_MS } from "@/server/newReviewCounts";

/**
 * What a workspace's last week brought, for the Monday email: posts from our
 * own rows, reviews and calls read from Google at that moment. Nothing is
 * stored. Whatever goes wrong at Google comes back as a problem, never as a
 * zero; only our own database can make this throw.
 */

/** Google's numbers come a few days late: enough days to hold two counted weeks. */
const CALL_DAYS_ASKED = 30;
const WEEK_DAYS = 7;
/** Google is usually two to four days behind. With nothing counted for longer than this, the listing is closed or gone. */
const CALLS_BEHIND_DAYS = 10;

export type ReviewsLastWeek =
  /** No Google Business Profile connected, or its login lists no location. */
  | { state: "none" }
  | { state: "problem"; problem: ListingProblem }
  | {
      state: "read";
      /** Watched locations that couldn't be read: not counted, never a zero. */
      failed: number;
      /** Watched locations past the limit of one read: not checked. */
      omitted: number;
      week: NewReviewCount;
      before: NewReviewCount;
      /** Without a reply, among the newest 50 of each location. */
      toAnswer: NewReviewCount;
      /** The first location with one to answer, for the button's link only. */
      answerAt: string | null;
    };

export type CallsLastWeek =
  /** No location chosen, or Google has counted fewer than 7 days, or none of late. */
  | { state: "none" }
  | { state: "problem"; problem: ListingProblem }
  | {
      state: "read";
      /** The listing's saved name. */
      title: string | null;
      /** The last seven days Google has counted (YYYY-MM-DD), not the calendar week. */
      firstDay: string;
      lastDay: string;
      count: number;
      /** The seven days before those, or null when Google hasn't counted them all. */
      before: number | null;
    };

export interface LastWeek {
  /** The week's Monday and Sunday, YYYY-MM-DD. */
  firstDay: string;
  lastDay: string;
  posts: number;
  reviews: ReviewsLastWeek;
  calls: CallsLastWeek;
  /** A Google location is chosen, so Ask for a review has a link to send. */
  hasLocation: boolean;
}

/** The Monday-to-Monday week that ended last in `timeZone`, and the week before it. */
export function lastWeekOf(
  now: Date,
  timeZone: string,
): { firstDay: string; lastDay: string; week: ReviewWindow; before: ReviewWindow } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now);
  const part = (type: string) => Number(parts.find((each) => each.type === type)?.value);
  const today = new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
  const sinceMonday = (today.getUTCDay() + 6) % 7;
  /** `days` after this week's Monday, as a calendar date. */
  const date = (days: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - sinceMonday + days));
  // Midnight by the zone's own clock, so a week with a clock change is an hour shorter or longer.
  const midnight = (days: number) => {
    const day = date(days);
    return zonedWallTimeToUtc(
      { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour: 0, minute: 0 },
      timeZone,
    );
  };
  const key = (days: number) => date(days).toISOString().slice(0, 10);
  return {
    firstDay: key(-7),
    lastDay: key(-1),
    week: { start: midnight(-7), end: midnight(0) },
    before: { start: midnight(-14), end: midnight(-7) },
  };
}

/**
 * The calls of the last seven days Google has counted, and of the seven before.
 * `rows` are oldest first, none missing. The newest may be days Google hasn't
 * counted yet, read as zeros: those are left out, or they would show as a drop.
 * `weekEnd` is the last day of the email's own week: calls long before it are no news.
 */
export function callsOf(title: string | null, rows: readonly ListingMetricRow[], weekEnd: string): CallsLastWeek {
  const through = lastCountedListingDay(rows);
  if (through === null || through < shiftDay(weekEnd, -CALLS_BEHIND_DAYS)) return { state: "none" };
  const days = rows.filter((row) => row.day <= through);
  if (days.length < WEEK_DAYS) return { state: "none" };
  const sum = (some: readonly ListingMetricRow[]) => some.reduce((total, row) => total + row.calls, 0);
  const these = days.slice(-WEEK_DAYS);
  return {
    state: "read",
    title,
    firstDay: these[0].day,
    lastDay: these[these.length - 1].day,
    count: sum(these),
    before: days.length >= 2 * WEEK_DAYS ? sum(days.slice(-2 * WEEK_DAYS, -WEEK_DAYS)) : null,
  };
}

/** The page's reviews without a reply: "or more" when all of them are and Google has older ones. */
function unanswered(page: NewestReviews): NewReviewCount {
  const count = reviewsNeedingReply(page) ?? 0;
  return { count, atLeast: page.hasMore && count > 0 && count === page.reviews.length };
}

async function readReviews(workspaceId: string, week: ReviewWindow, before: ReviewWindow): Promise<ReviewsLastWeek> {
  const read = await readNewestReviews(workspaceId, "owner", "monday email");
  if (read.state !== "read") return read;
  const { locations, failed, omitted } = read;
  const countedIn = (window: ReviewWindow) => addUp(locations.map(({ page }) => countIn(page.reviews, page.hasMore, window)));
  const toAnswer = locations.map(({ page }) => unanswered(page));
  return {
    state: "read",
    failed,
    omitted,
    week: countedIn(week),
    before: countedIn(before),
    toAnswer: addUp(toAnswer),
    answerAt: locations.find((_, index) => toAnswer[index].count > 0)?.locationName ?? null,
  };
}

/** Published successes in the week, a Feed and Story pair once, as the monthly report counts them. */
async function countPosts(workspaceId: string, { start, end }: ReviewWindow): Promise<number> {
  const results = await prisma.postJobResult.findMany({
    where: { workspaceId, status: "success", updatedAt: { gte: start, lt: end } },
    select: { postJobId: true, postJob: { select: { storyOfPostJobId: true } } },
  });
  return countPostsOnce(
    results.map((result) => ({ id: result.postJobId, storyOfPostJobId: result.postJob?.storyOfPostJobId ?? null })),
  );
}

export async function readLastWeek(workspaceId: string, now: Date, timeZone: string): Promise<LastWeek> {
  const { firstDay, lastDay, week, before } = lastWeekOf(now, timeZone);
  const [posts, reviews, numbers] = await Promise.all([
    countPosts(workspaceId, week),
    readReviews(workspaceId, week, before),
    readListingNumbers(workspaceId, listingMetricsRange(now, CALL_DAYS_ASKED)),
  ]);
  return {
    firstDay,
    lastDay,
    posts,
    reviews,
    calls: numbers.state === "read" ? callsOf(numbers.title, numbers.days, lastDay) : numbers,
    hasLocation: numbers.state !== "none",
  };
}
