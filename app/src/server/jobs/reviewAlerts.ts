import type { Prisma, SocialConnection } from "@prisma/client";
import { RetryAfterError } from "inngest";

import { listGbpLocationsWithToken } from "@/app/api/connections/google_business_profile/gbpLocations";
import { billingFieldsSelect, type BillingFields } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { WAITING_LOCATIONS_MAX } from "@/lib/needsYou";
import { planIncludes } from "@/lib/planFeatures";
import { utcDayKey } from "@/lib/usageLimits";
import { withOperatorOwnership } from "@/lib/workspaceStatus";
import {
  flagIfTokenRejected,
  googleFailureKind,
  isExpiredTokenFailure,
  withGoogleTokenRetry,
} from "@/server/googleFailure";
import {
  fetchReviews,
  refreshAccessToken,
  savedFirstWhenOver,
  savedLocationIn,
  watchedLocationNames,
  watchedLocationsSetting,
  type GoogleReview,
} from "@/server/googleReviews";
import { refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { isRetryableEmailError, sendEmail } from "@/server/notifications/email";
import {
  buildNewReviewsEmail,
  NEW_REVIEWS_SHOWN,
  type NewReviewSummary,
} from "@/server/notifications/newReviewsEmail";

/**
 * The new Google review email (2026-11-10). The `google-review-alerts` cron
 * runs one step each: `collectReviewAlertConnections` lists the Google
 * connections, oldest-checked first; `checkReviewConnections` asks Google for
 * each one's newest reviews for at most REVIEW_CHECK_BUDGET_MS; and
 * `sendReviewAlerts` emails the owners of each location that got new reviews.
 *
 * F2 (1 Dec): a connection's check covers every location its owner watches
 * (`watchedLocations`, read as the dashboard's waiting count reads it), not
 * only the saved one: six reviews at a second location went unnoticed for 11
 * days. One listing call, then one page per location, at most
 * WAITING_LOCATIONS_MAX with the saved location first. When the listing fails
 * the saved location is checked alone, as before, so a listing outage never
 * stops its email.
 *
 * Nothing about reviews is stored but these keys of `SocialConnection.metadata`:
 * - `reviewsSeen`, location resource name to the createTime of the newest
 *   review seen there. A review created after the marker is new. With no
 *   marker the check is a first check: it only sets the marker, so nobody is
 *   emailed about old reviews (a newly watched location's history is not
 *   news). An edited old review keeps its createTime, so it is not new.
 * - `reviewsSeenThrough` and `reviewsSeenFor`, the saved location's marker as
 *   the code before F2 kept it. Still written for the saved location, and read
 *   with its `reviewsSeen` key (the later wins), so either code can run during
 *   a release without emailing a review twice. A pair saved for another
 *   location, or with no location recorded, counts as missing.
 * - `reviewsCheckedAt`, when the connection was last checked: the order of the
 *   next run, so a run cut short by its time budget carries on from there.
 *
 * They are written by a guarded merge onto the row as it is at that moment
 * (saveReviewMarkerIfUnchanged), as gbpLocationTitle.ts writes a title.
 *
 * Order: for a location with new reviews the marker is saved only after its
 * owners' emails were attempted. A send that fails after its retry is logged and
 * the marker still moves: one missed email is better than the same reviews
 * emailed every day. A re-run of the send step on the same day sends nothing
 * twice: Resend drops a repeat of the idempotency key.
 *
 * Step outputs carry ids, location names and titles, and counts only. The send
 * step reads the location's first page again to quote the reviews, and reads
 * owners' addresses itself, so no review text and no address lands in a step's
 * stored output.
 */

/** The listing call's label in logs. */
const WHERE = "google-review-alerts";

/** No new connection is checked after this long; the rest wait for the next day. */
export const REVIEW_CHECK_BUDGET_MS = 120_000;

/**
 * R118-S 2: connections checked at once. One after another, at 1.5 to 3 s each
 * (a listing, then the locations' reviews side by side), the budget covered
 * only ~40 to 80, and the rest heard of their new reviews a day late. Four at
 * a time check 90 at 3 s in ~69 s and 150 in ~114 s.
 * The limit relied on: Google Business Profile allows 300 requests a minute
 * per API for the project (the 2026-11-01 platform-limits audit,
 * googleBusinessProfileClient.ts). A run asks for each watched location's
 * reviews once, so 90 to 150 listings of one location each stay under 300 in
 * the whole run, and four at a time at 1.5 s or more start at most 160
 * listings a minute. Reads only: the 10 edits a minute per profile do not apply.
 */
export const REVIEW_CHECK_PARALLEL = 4;

/**
 * The send step reads no listing again after this long, and each read is
 * bounded by REVIEW_ALERT_FETCH_TIMEOUT_MS; later emails go without excerpts.
 * With the sends' own worst case (40 x 4.6 s, problemDigest.ts) the step stays
 * inside Vercel's 300 s.
 */
export const REVIEW_ALERT_FETCH_BUDGET_MS = 60_000;
export const REVIEW_ALERT_FETCH_TIMEOUT_MS = 10_000;

/** Pause between two sends: Resend allows 10 requests a second per team, shared with other mail. */
export const REVIEW_ALERT_SEND_INTERVAL_MS = 600;

/** Wait before the one retry of a send that failed retryably and carried no usable delay. */
export const REVIEW_ALERT_RETRY_DELAY_MS = 2_000;

/**
 * A run sends at most this many emails; the listings left over keep their
 * marker and are emailed the next day. Sized like the daily problems email
 * (problemDigest.ts): 40 x 4.6 s worst case fits one step.
 */
export const REVIEW_ALERT_MAX_EMAILS_PER_RUN = 40;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** As problemDigest.ts: a RetryAfterError's delay, capped; the default otherwise. */
function retryDelayMs(error: unknown): number {
  if (!(error instanceof RetryAfterError)) return REVIEW_ALERT_RETRY_DELAY_MS;
  const raw = error.retryAfter;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  if (!Number.isFinite(ms)) return REVIEW_ALERT_RETRY_DELAY_MS;
  return Math.min(Math.max(ms, 0), REVIEW_ALERT_RETRY_DELAY_MS);
}

function metadataOf(row: { metadata: unknown }): Record<string, unknown> {
  return row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? (row.metadata as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Epoch ms of an RFC 3339 time, or NaN. Google sends up to nine fraction digits. */
function timeOf(value: string): number {
  return Date.parse(value);
}

/** The later of two RFC 3339 times; a time that does not parse loses. */
function later(a: string | null, b: string): string {
  if (!a || !(timeOf(a) > timeOf(b))) return b;
  return a;
}

/**
 * The marker saved for `locationName`, or null: none saved, or saved for
 * another location, or saved with no location recorded.
 */
export function seenThroughFor(metadata: Record<string, unknown>, locationName: string): string | null {
  if (nonEmptyString(metadata.reviewsSeenFor) !== locationName) return null;
  return nonEmptyString(metadata.reviewsSeenThrough);
}

function reviewsSeenOf(metadata: Record<string, unknown>): Record<string, unknown> {
  const value = metadata.reviewsSeen;
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/**
 * The marker for one location: its `reviewsSeen` key, and for the saved
 * location (`savedAs`, as `metadata.locationName` stores it) the legacy pair
 * too; the later of the two wins, and a time that does not parse is ignored.
 */
export function markerFor(
  metadata: Record<string, unknown>,
  locationName: string,
  savedAs?: string,
): string | null {
  const candidates = [
    nonEmptyString(reviewsSeenOf(metadata)[locationName]),
    savedAs ? seenThroughFor(metadata, savedAs) : null,
  ].filter((value): value is string => value !== null && Number.isFinite(timeOf(value)));
  return candidates.reduce<string | null>((best, value) => later(best, value), null);
}

/** True when `locationName` is the connection's saved location (`savedAs`: as the check found it saved). */
function isSavedLocation(metadata: Record<string, unknown>, locationName: string, savedAs?: string): boolean {
  const saved = nonEmptyString(metadata.locationName);
  return saved !== null && (saved === locationName || saved === savedAs);
}

function sameList(a: readonly string[], b: readonly string[] | null | undefined): boolean {
  return !!b && a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * True while `locationName` is still watched, read without a listing: no list
 * (all), a list that names it, or the very list the check read (`watched`, its
 * snapshot). The last covers a list sharing nothing with the listing, which
 * the check read as all (watchedAmong): after a reconnect with another Google
 * account it names none of the locations checked (F2 fix round 1). A list
 * changed since the check and no longer naming the location stops it.
 */
function stillWatched(
  metadata: Record<string, unknown>,
  locationName: string,
  watched: readonly string[] | null | undefined,
): boolean {
  const current = watchedLocationsSetting(metadata);
  return current === null || current.includes(locationName) || sameList(current, watched);
}

export interface NewReviewsResult {
  /** Reviews created after the marker, newest first. Empty on a first check. */
  newReviews: GoogleReview[];
  /** The marker to save: the newest createTime seen. */
  seenThrough: string;
  /** No marker was saved before: nothing is reported. */
  firstCheck: boolean;
}

/**
 * Which of `reviews` are new since `seenThrough`. With no marker yet, the marker
 * becomes the newest review's createTime (or `now` for a listing with none) and
 * nothing is new.
 */
export function findNewReviews(
  reviews: GoogleReview[],
  seenThrough: string | null,
  now: Date,
): NewReviewsResult {
  const dated = reviews.filter((review) => Number.isFinite(timeOf(review.createTime)));
  const newest = dated.reduce<string | null>(
    (best, review) => (best === null ? review.createTime : later(best, review.createTime)),
    null,
  );

  if (!seenThrough || !Number.isFinite(timeOf(seenThrough))) {
    return { newReviews: [], seenThrough: newest ?? now.toISOString(), firstCheck: true };
  }

  const since = timeOf(seenThrough);
  const newReviews = dated
    .filter((review) => timeOf(review.createTime) > since)
    .sort((a, b) => timeOf(b.createTime) - timeOf(a.createTime));
  return {
    newReviews,
    seenThrough: newReviews.length > 0 ? newReviews[0].createTime : seenThrough,
    firstCheck: false,
  };
}

/** One location's marker to merge. */
export interface MarkerWrite {
  locationName: string;
  seenThrough: string;
  /** On the saved location: `metadata.locationName` as the check found it (a store code there names it too). */
  savedAs?: string;
  /** `watchedLocations` as stored when the check read the row (null: all). */
  watched?: string[] | null;
}

/**
 * One read-then-write: the row is read again and each marker still watched
 * (stillWatched) is merged onto it as this location's `reviewsSeen` key, with
 * the check time, so nothing written meanwhile is lost: not the saved
 * location, the watch list, a title or another location's marker. For the
 * saved location the legacy pair is written too (a pair saved for another
 * location is replaced). A marker never moves backwards (an overlapping run
 * may have moved it further). Writes nothing when the connection is gone, or
 * when no marker was still watched and `stamp` is off. True when it wrote.
 */
export async function saveReviewMarkers(
  id: string,
  markers: MarkerWrite[],
  checkedAt: Date,
  { stamp }: { stamp: boolean },
): Promise<boolean> {
  const fresh = await prisma.socialConnection.findUnique({ where: { id }, select: { metadata: true } });
  if (!fresh) return false;
  const metadata = metadataOf(fresh);
  const accepted = markers.filter((marker) => stillWatched(metadata, marker.locationName, marker.watched));
  if (accepted.length === 0 && !stamp) return false;

  const next: Record<string, unknown> = { ...metadata };
  if (accepted.length > 0) {
    const seen = reviewsSeenOf(metadata);
    const saved = nonEmptyString(metadata.locationName);
    for (const marker of accepted) {
      seen[marker.locationName] = later(nonEmptyString(seen[marker.locationName]), marker.seenThrough);
      if (saved && isSavedLocation(metadata, marker.locationName, marker.savedAs)) {
        next.reviewsSeenThrough = later(seenThroughFor(metadata, saved), marker.seenThrough);
        next.reviewsSeenFor = saved;
      }
    }
    next.reviewsSeen = seen;
  }
  next.reviewsCheckedAt = checkedAt.toISOString();

  await prisma.socialConnection.update({
    where: { id },
    data: { metadata: next as Prisma.InputJsonValue },
  });
  return true;
}

/**
 * One location's marker (saveReviewMarkers), or with no `seenThrough` the
 * check time only. False when nothing was written.
 */
export async function saveReviewMarkerIfUnchanged(
  id: string,
  locationName: string,
  marker: { seenThrough?: string; checkedAt: Date },
  savedAs?: string,
  watched?: string[] | null,
): Promise<boolean> {
  const markers = marker.seenThrough ? [{ locationName, seenThrough: marker.seenThrough, savedAs, watched }] : [];
  return saveReviewMarkers(id, markers, marker.checkedAt, { stamp: !marker.seenThrough });
}

/**
 * Every Google Business Profile connection's id, never-checked first, then
 * oldest `reviewsCheckedAt` first. The checks themselves skip the ones that
 * cannot be checked, and log why.
 */
export async function collectReviewAlertConnections(): Promise<string[]> {
  const rows = await prisma.socialConnection.findMany({
    where: { platform: "google_business_profile" },
    select: { id: true, metadata: true },
    orderBy: { id: "asc" },
  });
  const checkedAt = (row: { metadata: unknown }) => {
    const value = nonEmptyString(metadataOf(row).reviewsCheckedAt);
    const time = value ? timeOf(value) : NaN;
    return Number.isFinite(time) ? time : -Infinity;
  };
  return rows
    .map((row) => ({ id: row.id, at: checkedAt(row) }))
    .sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1))
    .map((row) => row.id);
}

/**
 * A location with new reviews, for the send step: ids, the location's name and
 * title, and counts only, never review text, secrets or addresses (Inngest
 * stores step outputs).
 */
export interface ReviewAlert {
  connectionId: string;
  workspaceId: string;
  /** The location checked: the send step quotes it and the marker guard compares it. */
  locationName: string;
  /** On the saved location: `metadata.locationName` as the check found it. */
  savedAs?: string;
  /** The location's title in the listing, when the listing answered. */
  title?: string;
  /** `watchedLocations` as stored when the check read the row (null: all): the send step's guard compares it. */
  watched?: string[] | null;
  /** The marker to save once the owners' emails were attempted. */
  seenThrough: string;
  /** How many reviews are new. */
  count: number;
  /** The newest NEW_REVIEWS_SHOWN of them, by Google review id, newest first. */
  reviewIds: string[];
}

export interface ReviewCheckResult {
  alerts: ReviewAlert[];
  /** Connections Google was asked about (or whose token refresh was tried). */
  checked: number;
  /** Connections not asked: gone, or needing reconnection. */
  skipped: number;
  /** Checked connections whose check failed, wholly or at some location; retried the next day. */
  failed: number;
  /** Connections not reached before the time budget ran out. */
  left: number;
}

/**
 * A usable access token: the stored one, or a refreshed one (saved by the shared
 * refresh path). R23 client-journey L1: judged by refreshGoogleTokenEarly (5
 * minutes early, real clock), not a run's collect-time `now`: a step runs for up
 * to its time budget and the send step after the check, so a token fine at
 * collect time can die mid-run. The check and listingMetrics.ts refresh the
 * row the same way, keeping it for the one retry after an expired-token 401.
 */
async function accessTokenOf(connection: SocialConnection): Promise<string> {
  return (await refreshGoogleTokenEarly(connection, refreshAccessToken)).accessToken;
}

/** A location one connection's check reads. */
interface CheckTarget {
  /** The resource name, or the saved value as stored when the listing failed. */
  locationName: string;
  savedAs?: string;
  title?: string;
}

/**
 * The locations to check for one connection: the watched ones in the listing,
 * at most WAITING_LOCATIONS_MAX, the saved one first when over (the waiting
 * count's rule). When the listing fails (or runs past `limit.deadline`), the
 * saved location alone, and the saved location first when a listing that
 * missed some accounts doesn't name it, so an outage never stops its email;
 * in both, only when the stored list watches it (none: all). With no saved
 * location (`saved` null) there is no such fallback: a failed listing checks
 * nothing (R72 RD item 1: the waiting count still counts these locations, so
 * the email covers them too). An expired token is thrown, for the caller's one
 * refresh.
 */
async function locationsToCheck(
  row: SocialConnection,
  metadata: Record<string, unknown>,
  saved: string | null,
  limit: { deadline: number; now: () => number },
): Promise<CheckTarget[]> {
  const watched = watchedLocationsSetting(metadata);
  const savedWatched = saved !== null && (watched === null || watched.includes(saved));
  const savedTarget: CheckTarget | null = saved === null ? null : { locationName: saved, savedAs: saved };
  let listing: Awaited<ReturnType<typeof listGbpLocationsWithToken>> | null;
  try {
    listing = await listGbpLocationsWithToken(
      { id: row.id, accessToken: row.accessToken ?? "", refreshToken: row.refreshToken ?? null, expiresAt: row.expiresAt },
      WHERE,
      limit,
    );
  } catch (error) {
    if (isExpiredTokenFailure(error)) throw error;
    listing = null;
  }
  if (!listing?.ok) {
    logger.warn("[reviews] Couldn't list the Google locations; checking the saved one only if it is watched", {
      connectionId: row.id,
      savedWatched,
    });
    return savedWatched && savedTarget ? [savedTarget] : [];
  }

  const savedListed = saved === null ? null : (savedLocationIn(listing.locations, saved)?.resourceName ?? null);
  const titles = new Map(listing.locations.map((location) => [location.resourceName, location.title]));
  const targets: CheckTarget[] = savedFirstWhenOver(watchedLocationNames(metadata, listing.locations), savedListed).map(
    (name) => {
      const title = titles.get(name);
      return {
        locationName: name,
        ...(saved !== null && name === savedListed ? { savedAs: saved } : {}),
        ...(title ? { title } : {}),
      };
    },
  );
  if (!savedListed && !listing.complete && savedWatched && savedTarget) targets.unshift(savedTarget);
  return targets.slice(0, WAITING_LOCATIONS_MAX);
}

/**
 * Checks the connections in `ids` until REVIEW_CHECK_BUDGET_MS has passed
 * (`clock` is the real clock), REVIEW_CHECK_PARALLEL at a time, each started
 * in the order given (the oldest-checked first). Each location with new
 * reviews comes back as an alert, in the order of `ids`, and keeps its marker
 * for the send step; every other checked location gets its check time (and,
 * on a first check, its marker) now, in one write per connection. A
 * connection's locations are read side by side, so it takes one listing call
 * and one review call's time, not ten; the listing stops at the end of the
 * budget.
 */
export async function checkReviewConnections(
  ids: string[],
  now: Date,
  clock: () => number = Date.now,
): Promise<ReviewCheckResult> {
  const startedAt = clock();
  const result: ReviewCheckResult = { alerts: [], checked: 0, skipped: 0, failed: 0, left: 0 };
  // Per connection, by its place in `ids`, so the send step meets them in that order.
  const alertsAt: ReviewAlert[][] = [];
  let next = 0;

  const worker = async () => {
    while (next < ids.length && clock() - startedAt <= REVIEW_CHECK_BUDGET_MS) {
      const index = next++;
      alertsAt[index] = await checkReviewConnection(ids[index], now, result, {
        deadline: startedAt + REVIEW_CHECK_BUDGET_MS,
        now: clock,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(REVIEW_CHECK_PARALLEL, ids.length) }, worker));

  result.alerts = alertsAt.flat();
  result.left = ids.length - next;
  if (result.left > 0) {
    logger.info("[reviews] Review check time budget reached; the rest are checked tomorrow", { left: result.left });
  }
  return result;
}

/**
 * One connection's check for checkReviewConnections: its counts go into
 * `result`, its alerts are returned. `limit` bounds the listing.
 */
async function checkReviewConnection(
  id: string,
  now: Date,
  result: ReviewCheckResult,
  limit: { deadline: number; now: () => number },
): Promise<ReviewAlert[]> {
  const alerts: ReviewAlert[] = [];
  let connection: SocialConnection | null;
  try {
    connection = await prisma.socialConnection.findUnique({ where: { id } });
  } catch (error) {
    // R118-S fix round 1: one connection's failed read is that connection's
    // failure, as a failed Google call is; the other checks finish.
    result.failed++;
    logConnectionFailure(id, error);
    await stampChecked(id, now);
    return alerts;
  }
  if (!connection) {
    result.skipped++;
    return alerts;
  }
  const metadata = metadataOf(connection);
  const saved = nonEmptyString(metadata.locationName);
  if (connection.needsReconnect) {
    result.skipped++;
    logger.warn("[reviews] Skipped a Google connection in the review check", {
      connectionId: id,
      reason: "needs_reconnect",
    });
    return alerts;
  }

  result.checked++;
  // The row whose tokens this check sends, with their stored expiry: a 401 on
  // a token that ran out on the way (the early refresh failed) is refreshed
  // once and read once more, never flagged (R27 platform-clients L1).
  let used: SocialConnection | null = null;
  try {
    used = await refreshGoogleTokenEarly(connection, refreshAccessToken);
    const { targets, settled } = await withGoogleTokenRetry(used, refreshAccessToken, async (row) => {
      used = row;
      const accessToken = row.accessToken ?? "";
      const targets = await locationsToCheck(row, metadata, saved, limit);
      const settled = await Promise.allSettled(
        targets.map((target) => fetchReviews(accessToken, target.locationName, { newestFirst: true })),
      );
      // A token Google refused fails every location alike: the whole
      // connection goes to the refresh-once and flag path, as the waiting count does.
      for (const outcome of settled) {
        if (
          outcome.status === "rejected" &&
          (isExpiredTokenFailure(outcome.reason) || googleFailureKind(outcome.reason) === "reconnect")
        ) {
          throw outcome.reason;
        }
      }
      return { targets, settled };
    });

    const watched = watchedLocationsSetting(metadata);
    const writes: MarkerWrite[] = [];
    let checkedOnly = false;
    let locationFailed = false;
    for (let at = 0; at < targets.length; at++) {
      const target = targets[at];
      const outcome = settled[at];
      if (outcome.status === "rejected") {
        locationFailed = true;
        logger.warn("[reviews] Review check failed at one location; carrying on", {
          connectionId: id,
          error: outcome.reason instanceof Error ? outcome.reason.name : "unknown",
          code: (outcome.reason as { code?: unknown } | null)?.code,
        });
        continue;
      }
      const found = findNewReviews(outcome.value, markerFor(metadata, target.locationName, target.savedAs), now);

      if (found.newReviews.length === 0) {
        if (found.firstCheck) {
          writes.push({ locationName: target.locationName, seenThrough: found.seenThrough, savedAs: target.savedAs, watched });
        }
        checkedOnly = true;
        continue;
      }

      alerts.push({
        connectionId: id,
        workspaceId: connection.workspaceId,
        locationName: target.locationName,
        ...(target.savedAs ? { savedAs: target.savedAs } : {}),
        ...(target.title ? { title: target.title } : {}),
        watched,
        seenThrough: found.seenThrough,
        count: found.newReviews.length,
        reviewIds: found.newReviews.slice(0, NEW_REVIEWS_SHOWN).map((review) => review.reviewId),
      });
    }
    if (locationFailed) result.failed++;
    // One read-then-write for the whole connection (F2 fix round 1): a
    // Settings save made meanwhile is overwritten at most once a day, as
    // before. Locations with new reviews get theirs after the send.
    if (checkedOnly || locationFailed) await saveReviewMarkers(id, writes, now, { stamp: true });
  } catch (error) {
    result.failed++;
    // R25: one rule on every Google call. A token Google refused flags the row
    // (guarded by the tokens sent); the health sweep's notices step emails the
    // owners once for that flag, and tomorrow's check skips the row.
    await flagIfTokenRejected(error, used);
    logConnectionFailure(id, error);
    await stampChecked(id, now);
  }
  return alerts;
}

/** The error kind only: a message could quote a URL. */
function logConnectionFailure(id: string, error: unknown): void {
  logger.warn("[reviews] Review check failed for a Google connection; carrying on", {
    connectionId: id,
    error: error instanceof Error ? error.name : "unknown",
    code: (error as { code?: unknown } | null)?.code,
  });
}

/** Stamped, so a connection that keeps failing goes behind the others tomorrow. */
async function stampChecked(id: string, now: Date): Promise<void> {
  try {
    await saveReviewMarkers(id, [], now, { stamp: true });
  } catch {
    // Best effort: the next run checks it again either way.
  }
}

export interface ReviewAlertSendResult {
  sent: number;
  failed: number;
  /** Locations over the per-run cap, not emailed; their marker waits for tomorrow. */
  left: number;
}

function summarize(review: GoogleReview): NewReviewSummary {
  return {
    starRating: review.starRating,
    reviewerName: review.reviewer?.displayName ?? "",
    ...(review.comment ? { comment: review.comment } : {}),
  };
}

/**
 * The excerpts for `alert`: its location's first page read again, the reviews it
 * names picked out in its order. Null when the read fails; the email then goes
 * with the count and the link only.
 */
async function loadExcerpts(
  connection: SocialConnection,
  alert: ReviewAlert,
): Promise<NewReviewSummary[] | null> {
  try {
    const accessToken = await accessTokenOf(connection);
    const reviews = await fetchReviews(accessToken, alert.locationName, {
      newestFirst: true,
      timeoutMs: REVIEW_ALERT_FETCH_TIMEOUT_MS,
    });
    const byId = new Map(reviews.map((review) => [review.reviewId, review]));
    return alert.reviewIds.flatMap((id) => {
      const review = byId.get(id);
      return review ? [summarize(review)] : [];
    });
  } catch (error) {
    logger.warn("[reviews] Couldn't read the new reviews again; emailing without excerpts", {
      connectionId: alert.connectionId,
      error: error instanceof Error ? error.name : "unknown",
      code: (error as { code?: unknown } | null)?.code,
    });
    return null;
  }
}

/** One alert of a location, read for the send: its connection and the owners to email. */
interface ReadyAlert {
  alert: ReviewAlert;
  connection: SocialConnection & { workspace: { name: string } & BillingFields };
  recipients: Array<{ userId: string; user: { email: string } }>;
  /** The alert's location is its connection's saved one. */
  saved: boolean;
}

/**
 * Reads one alert's connection and the owners to email. Null when the location
 * is gone or no longer watched since the check (not emailed, marker unchanged),
 * or when the read failed (marker unchanged: the same reviews are found again
 * tomorrow).
 */
async function readAlert(alert: ReviewAlert, now: Date): Promise<ReadyAlert | null> {
  try {
    const connection = await prisma.socialConnection.findUnique({
      where: { id: alert.connectionId },
      // P1: the plan columns too, only with billing on.
      include: { workspace: { select: { name: true, ...billingFieldsSelect() } } },
    });
    if (!connection || !stillWatched(metadataOf(connection), alert.locationName, alert.watched)) {
      logger.warn("[reviews] Location gone or no longer watched since the check; not emailed", {
        connectionId: alert.connectionId,
      });
      return null;
    }
    // R93-F: billed by hand (an operator among the owners) is never ended.
    const workspace = await withOperatorOwnership(alert.workspaceId, connection.workspace, now);
    const recipients = planIncludes(workspace, "reviewAlerts", process.env, now)
      ? await prisma.workspaceMember.findMany({
          where: { workspaceId: alert.workspaceId, role: "owner", user: { notifyNewReviews: true } },
          select: { userId: true, user: { select: { email: true } } },
          orderBy: { userId: "asc" },
        })
      : [];
    const saved = isSavedLocation(metadataOf(connection), alert.locationName, alert.savedAs);
    return { alert, connection, recipients, saved };
  } catch (error) {
    logger.error("[reviews] Couldn't read a listing or its owners; carrying on", {
      error,
      connectionId: alert.connectionId,
    });
    return null;
  }
}

/**
 * Emails each alert's workspace owners who kept `notifyNewReviews` on, one send
 * every REVIEW_ALERT_SEND_INTERVAL_MS, then saves that listing's marker. A
 * retryable failure (thrown under throwOnRetryable) is retried once after its
 * delay; one owner's failure never stops the rest. At most
 * REVIEW_ALERT_MAX_EMAILS_PER_RUN sends: a location whose owners would go over it
 * is left, marker unchanged, for the next day. A location neither saved nor
 * watched any more since the check is skipped. Each location's email has its
 * own title, link and idempotency key, so two locations' emails on one day are
 * not dropped as repeats.
 *
 * R72 RD item 2: one Google login connected in several workspaces lists the
 * same locations in each, so the check returns one alert per connection for a
 * location. The alerts are taken a location at a time, and an owner gets ONE
 * email for it: from the connection whose saved location it is, else the first
 * in order, so the link opens the workspace the location belongs to. The
 * copies are dropped before the cap is counted, the key is (owner, location,
 * day) so a re-run sends no copy either, and every copy's marker moves after
 * the one send was attempted.
 *
 * P1: a workspace whose plan does not include the email gets none, and its
 * marker still moves, so choosing Growth later sends no backlog.
 */
export async function sendReviewAlerts(
  alerts: ReviewAlert[],
  now: Date,
  clock: () => number = Date.now,
): Promise<ReviewAlertSendResult> {
  const startedAt = clock();
  const day = utcDayKey(now);
  const appBaseUrl = process.env.NEXTAUTH_URL || null;
  let sent = 0;
  let failed = 0;
  let attempts = 0;
  let first = true;
  let done = 0;

  const byLocation = new Map<string, ReviewAlert[]>();
  for (const alert of alerts) {
    const group = byLocation.get(alert.locationName);
    if (group) group.push(alert);
    else byLocation.set(alert.locationName, [alert]);
  }

  for (const group of byLocation.values()) {
    const ready: ReadyAlert[] = [];
    for (const alert of group) {
      const read = await readAlert(alert, now);
      if (read) ready.push(read);
    }

    // Each owner's one email for this location: a saved location's alert wins over the first.
    const chosen = new Map<string, number>();
    ready.forEach((item, index) => {
      for (const recipient of item.recipients) {
        const current = chosen.get(recipient.userId);
        if (current === undefined || (item.saved && !ready[current].saved)) chosen.set(recipient.userId, index);
      }
    });

    if (attempts > 0 && attempts + chosen.size > REVIEW_ALERT_MAX_EMAILS_PER_RUN) {
      const left = alerts.length - done;
      logger.warn("[reviews] New review email cap reached; the rest are sent tomorrow", {
        cap: REVIEW_ALERT_MAX_EMAILS_PER_RUN,
        left,
      });
      return { sent, failed, left };
    }

    for (const [index, { alert, connection, recipients }] of ready.entries()) {
      const mine = recipients.filter((recipient) => chosen.get(recipient.userId) === index);
      if (mine.length === 0) continue;

      const excerpts =
        clock() - startedAt <= REVIEW_ALERT_FETCH_BUDGET_MS ? await loadExcerpts(connection, alert) : null;
      const metadata = metadataOf(connection);
      const savedTitle = isSavedLocation(metadata, alert.locationName, alert.savedAs)
        ? nonEmptyString(metadata.locationTitle)
        : null;
      const email = buildNewReviewsEmail({
        workspaceId: alert.workspaceId,
        locationTitle: nonEmptyString(alert.title) ?? savedTitle ?? connection.workspace.name,
        locationName: alert.locationName,
        count: alert.count,
        reviews: excerpts,
        appBaseUrl,
      });

      for (const recipient of mine) {
        if (!first) await sleep(REVIEW_ALERT_SEND_INTERVAL_MS);
        first = false;
        attempts++;

        const send = () =>
          sendEmail(
            { to: recipient.user.email, ...email },
            {
              idempotencyKey: `reviews/${recipient.userId}/${alert.locationName}/${day}`,
              throwOnRetryable: true,
            },
          );
        try {
          try {
            await send();
          } catch (error) {
            if (!isRetryableEmailError(error)) throw error;
            await sleep(retryDelayMs(error));
            await send();
          }
          sent++;
        } catch (error) {
          failed++;
          logger.error("[reviews] Couldn't send one new review email; carrying on", {
            error,
            userId: recipient.userId,
            connectionId: alert.connectionId,
          });
        }
      }
    }

    for (const { alert } of ready) {
      try {
        await saveReviewMarkerIfUnchanged(
          alert.connectionId,
          alert.locationName,
          { seenThrough: alert.seenThrough, checkedAt: now },
          alert.savedAs,
          alert.watched,
        );
      } catch (error) {
        // Tomorrow's key differs, so these reviews may be emailed once more.
        logger.error("[reviews] Couldn't save a location's review marker", {
          error,
          connectionId: alert.connectionId,
        });
      }
    }
    done += group.length;
  }

  return { sent, failed, left: 0 };
}
