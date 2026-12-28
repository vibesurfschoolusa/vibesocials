import type { SocialConnection } from "@prisma/client";

import { prisma } from "@/lib/db";
import { fetchWithinLimit } from "@/lib/fetchWithTimeout";
import type { ListingMetricRow, ListingProblem } from "@/lib/listingMetrics";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import {
  classifyGoogleFailure,
  flagIfTokenRejected,
  googleErrorFields,
  withGoogleTokenRetry,
  type GoogleFailureKind,
} from "@/server/googleFailure";
import { locationIdOf } from "@/server/googleReviews";
import { refreshConnectionToken } from "@/server/platforms/connectionRefresh";
import { resolveGbpLocationName } from "@/server/platforms/gbpLocation";
import { refreshGoogleToken, refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { budgetedTimeout } from "@/server/platforms/publishBudget";
import { readGoogleErrorBody } from "@/server/platforms/rateLimited";

/**
 * The Google listing's daily numbers (views, calls, direction requests, website
 * clicks), read from Google each time the dashboard card, a monthly report or
 * its email needs them. Nothing is stored (2026-12-28): Google's Business
 * Profile API policy allows keeping its data "temporarily for no more than 30
 * calendar days" (https://developers.google.com/my-business/content/policies),
 * and the daily job this replaces kept it for as long as the listing stayed
 * connected. Google gives past months on request, so nothing is lost.
 *
 * Reading changes nothing at Google. Logs never name the location.
 *
 * Reference (read 2026-11-10):
 * https://developers.google.com/my-business/reference/performance/rest/v1/locations/fetchMultiDailyMetricsTimeSeries
 * https://developers.google.com/my-business/reference/performance/rest/v1/DailyMetric
 */

/** The longest a page or an email waits: the token refresh, a store code's lookup and the numbers together. */
export const LISTING_NUMBERS_BUDGET_MS = 10_000;

/**
 * One limit per workspace for every surface together, so a client link opened
 * over and over can't use up what Google allows the app (300 requests a minute
 * for all workspaces, https://developers.google.com/my-business/content/limits).
 */
export const LISTING_READS_PER_WINDOW = 60;
export const LISTING_READS_WINDOW_MS = 10 * 60_000;
/**
 * Fewer for a location saved by its store code: each of its reads first asks
 * Google for the login's accounts and for every account's locations.
 */
export const STORE_CODE_READS_PER_WINDOW = 20;
/** As the Settings picker reads them (R82-T), so a login with many accounts still fits the time above. */
export const ACCOUNTS_AT_ONCE = 3;

const PERFORMANCE_BASE = "https://businessprofileperformance.googleapis.com/v1";
const DAY_MS = 86_400_000;

/** The metrics asked for, and the number each one adds to. */
const METRIC_COLUMNS = {
  BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: "searchViews",
  BUSINESS_IMPRESSIONS_MOBILE_SEARCH: "searchViews",
  BUSINESS_IMPRESSIONS_DESKTOP_MAPS: "mapsViews",
  BUSINESS_IMPRESSIONS_MOBILE_MAPS: "mapsViews",
  CALL_CLICKS: "calls",
  BUSINESS_DIRECTION_REQUESTS: "directionRequests",
  WEBSITE_CLICKS: "websiteClicks",
} as const;

type MetricColumn = (typeof METRIC_COLUMNS)[keyof typeof METRIC_COLUMNS];

/** Inclusive range of days, as YYYY-MM-DD. */
export interface DayRange {
  start: string;
  end: string;
}

export type ListingNumbers =
  /** No Google Business Profile connected, or no location chosen. */
  | { state: "none" }
  /** A location is chosen, but its numbers didn't load. */
  | { state: "problem"; problem: ListingProblem }
  /** `days` is empty when Google has none for the range; `title` is the location's saved name. */
  | { state: "read"; title: string | null; days: ListingMetricRow[] };

/** Failures only someone in Settings can fix: sign in to Google again, or choose the location again. */
export const CONNECTION_KINDS: ReadonlySet<GoogleFailureKind> = new Set(["reconnect", "access", "notFound", "chooseAgain"]);

function metadataOf(row: { metadata: unknown }): Record<string, unknown> {
  return row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? (row.metadata as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function keyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function msOf(key: string): number {
  return Date.parse(`${key}T00:00:00.000Z`);
}

/** The `days` days ending yesterday (UTC): today's numbers are never in yet. */
export function listingMetricsRange(now: Date, days: number): DayRange {
  const end = msOf(keyOf(now.getTime())) - DAY_MS;
  return { start: keyOf(end - (days - 1) * DAY_MS), end: keyOf(end) };
}

/** GET locations/{id}:fetchMultiDailyMetricsTimeSeries with every metric and the range. */
export function buildListingMetricsUrl(locationId: string, range: DayRange): string {
  const url = new URL(
    `${PERFORMANCE_BASE}/locations/${encodeURIComponent(locationId)}:fetchMultiDailyMetricsTimeSeries`,
  );
  for (const metric of Object.keys(METRIC_COLUMNS)) url.searchParams.append("dailyMetrics", metric);
  for (const [name, key] of [
    ["start_date", range.start],
    ["end_date", range.end],
  ] as const) {
    const [year, month, day] = key.split("-").map(Number);
    url.searchParams.set(`dailyRange.${name}.year`, String(year));
    url.searchParams.set(`dailyRange.${name}.month`, String(month));
    url.searchParams.set(`dailyRange.${name}.day`, String(day));
  }
  return url.toString();
}

interface DatedValue {
  date?: { year?: number; month?: number; day?: number };
  value?: unknown;
}

interface PerformanceAnswer {
  multiDailyMetricTimeSeries?: Array<{
    dailyMetricTimeSeries?: Array<{
      dailyMetric?: string;
      dailySubEntityType?: unknown;
      timeSeries?: { datedValues?: DatedValue[] };
    }>;
  }>;
}

/** A count: Google sends int64 as a string and leaves the value out when it is zero. */
function countOf(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function dayOf(date: DatedValue["date"]): string | null {
  // A date without a day stands for a month: not a daily value.
  if (!date?.year || !date.month || !date.day) return null;
  const ms = Date.UTC(date.year, date.month - 1, date.day);
  return Number.isFinite(ms) ? keyOf(ms) : null;
}

/**
 * The days of one answer, oldest first. Every day from the first to the last
 * day Google answered (inside `range`) gets a row, a missing value or metric
 * read as zero; no day outside what Google answered is invented.
 */
export function parseListingMetrics(body: unknown, range: DayRange): ListingMetricRow[] {
  const values = new Map<string, Partial<Record<MetricColumn, number>>>();
  for (const group of (body as PerformanceAnswer | null)?.multiDailyMetricTimeSeries ?? []) {
    for (const series of group.dailyMetricTimeSeries ?? []) {
      const column = METRIC_COLUMNS[series.dailyMetric as keyof typeof METRIC_COLUMNS];
      // A breakdown would count the same impressions twice; none is asked for.
      if (!column || series.dailySubEntityType) continue;
      for (const point of series.timeSeries?.datedValues ?? []) {
        const day = dayOf(point.date);
        if (!day || day < range.start || day > range.end) continue;
        const sums = values.get(day) ?? {};
        sums[column] = (sums[column] ?? 0) + countOf(point.value);
        values.set(day, sums);
      }
    }
  }
  if (values.size === 0) return [];

  const answered = [...values.keys()].sort();
  const days: ListingMetricRow[] = [];
  for (let ms = msOf(answered[0]); ms <= msOf(answered[answered.length - 1]); ms += DAY_MS) {
    const sums = values.get(keyOf(ms)) ?? {};
    days.push({
      day: keyOf(ms),
      searchViews: sums.searchViews ?? 0,
      mapsViews: sums.mapsViews ?? 0,
      calls: sums.calls ?? 0,
      directionRequests: sums.directionRequests ?? 0,
      websiteClicks: sums.websiteClicks ?? 0,
    });
  }
  return days;
}

/**
 * One request to Google for `range` (at most 90 days, which it answers in one).
 * `locationName` is the stored `accounts/{a}/locations/{id}`, or a store code.
 * Throws on a refusal, with Google's status and reasons but never its message,
 * which can name the location.
 */
async function fetchListingDays(
  accessToken: string,
  locationName: string,
  range: DayRange,
  deadline: number,
): Promise<ListingMetricRow[]> {
  const locationId = locationIdOf(
    await resolveGbpLocationName(accessToken, locationName, deadline, undefined, ACCOUNTS_AT_ONCE),
  );
  if (!locationId) {
    throw Object.assign(new Error("The Google location could not be read"), { code: "GBP_LISTING_LOCATION_UNREADABLE" });
  }
  const response = await fetchWithinLimit(
    buildListingMetricsUrl(locationId, range),
    { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" },
    budgetedTimeout(LISTING_NUMBERS_BUDGET_MS, deadline),
  );
  if (!response.ok) {
    throw Object.assign(
      new Error(`Failed to read the Google listing numbers (status ${response.status})`),
      { code: "GBP_LISTING_METRICS_FETCH_FAILED", status: response.status },
      googleErrorFields(await readGoogleErrorBody(response)),
    );
  }
  return parseListingMetrics(await response.json(), range);
}

/**
 * The numbers of the listing `workspaceId` has chosen now, for `range`. A
 * listing chosen before is never read. Whatever goes wrong at Google comes back
 * as a `problem` within LISTING_NUMBERS_BUDGET_MS, so a page or an email never
 * fails over these numbers; only our own database can make this throw.
 */
export async function readListingNumbers(workspaceId: string, range: DayRange): Promise<ListingNumbers> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform: "google_business_profile" } },
  });
  if (!connection) return { state: "none" };
  const metadata = metadataOf(connection);
  const locationName = nonEmptyString(metadata.locationName);
  if (!locationName) return { state: "none" };
  // Flagged already: Google would refuse, and Settings asks for the reconnect.
  if (connection.needsReconnect || !connection.accessToken) return { state: "problem", problem: "connection" };

  const limit = await checkRateLimit({
    userId: `workspace:${workspaceId}`,
    route: "google-listing-numbers",
    limit: locationName.startsWith("accounts/") ? LISTING_READS_PER_WINDOW : STORE_CODE_READS_PER_WINDOW,
    windowMs: LISTING_READS_WINDOW_MS,
  });
  if (!limit.allowed) {
    logger.warn("[listing-numbers] A workspace reached its limit of reads; Google wasn't asked", { workspaceId });
    return { state: "problem", problem: "try-later" };
  }

  const deadline = Date.now() + LISTING_NUMBERS_BUDGET_MS;
  const renew = (row: SocialConnection) =>
    refreshConnectionToken(row, (current) => refreshGoogleToken(current, { deadline }), { deadline });
  // The row whose token Google was sent: a refusal flags that one.
  let used = connection;
  try {
    used = await refreshGoogleTokenEarly(connection, renew);
    const days = await withGoogleTokenRetry(used, renew, (row) => {
      used = row;
      return fetchListingDays(row.accessToken ?? "", locationName, range, deadline);
    });
    return { state: "read", title: nonEmptyString(metadata.locationTitle), days };
  } catch (error) {
    const kind = classifyGoogleFailure(await flagIfTokenRejected(error, used), "listing numbers");
    return { state: "problem", problem: CONNECTION_KINDS.has(kind) ? "connection" : "try-later" };
  }
}
