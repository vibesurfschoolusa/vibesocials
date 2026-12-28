import type { SocialConnection } from "@prisma/client";

import { listGbpLocationsWithToken } from "@/app/api/connections/google_business_profile/gbpLocations";
// The most locations one load reads (each is its own reviews fetch; the
// dashboard asks on every visit), shared with the card's line that says so.
import { WAITING_LOCATIONS_MAX } from "@/lib/needsYou";
import {
  classifyGoogleFailure,
  googleFailureKind,
  isExpiredTokenFailure,
  type GoogleFailureKind,
} from "@/server/googleFailure";
import {
  savedFirstWhenOver,
  savedLocationIn,
  savedLocationName,
  watchedLocationNames,
  type ReviewsReader,
} from "@/server/googleReviews";

/**
 * The newest reviews at the locations a workspace watches: the one reader for
 * the dashboard's waiting count (GET /api/reviews/waiting), the Monday email
 * and "Ask for a review" (newReviewCounts.ts), so they never disagree. Nothing is stored, and nothing logged
 * names a location, a reviewer or a review.
 */

export interface WatchedLocation<Page> {
  locationName: string;
  title: string;
  /** What `readPage` gave: the location's newest reviews. */
  page: Page;
}

export type WatchedReviews<Page> =
  /** Google's list of locations failed, so none was read. */
  | { ok: false; kind: GoogleFailureKind }
  | {
      ok: true;
      locations: WatchedLocation<Page>[];
      /** Watched locations past WAITING_LOCATIONS_MAX, not read. */
      omitted: number;
      /** Why each location whose reviews didn't load failed; they are left out of `locations`. */
      failures: GoogleFailureKind[];
    };

/**
 * An owner's watched locations (at most WAITING_LOCATIONS_MAX), or a member's
 * saved one, each read with `readPage`. A token Google refuses is thrown, for
 * the caller's withGoogleTokenRetry and flagIfTokenRejected. `limit` is the
 * listing's (listGbpLocationsWithToken); `readPage` keeps its own.
 */
export async function readWatchedReviews<Page>(params: {
  /** The row whose token the calls send. */
  row: SocialConnection;
  role: ReviewsReader;
  /** The caller, for the log. */
  where: string;
  readPage: (accessToken: string, locationName: string) => Promise<Page>;
  limit?: { deadline?: number; timeoutMs?: number };
}): Promise<WatchedReviews<Page>> {
  const { row, role, where, readPage, limit } = params;
  const accessToken = row.accessToken ?? "";
  const saved = savedLocationName(row.metadata);

  let targets: { locationName: string; title: string }[];
  let omitted = 0;
  if (role === "member") {
    targets = saved ? [{ locationName: saved, title: savedTitle(row.metadata) ?? saved }] : [];
  } else {
    const listing = await listGbpLocationsWithToken(
      { id: row.id, accessToken, refreshToken: row.refreshToken ?? null, expiresAt: row.expiresAt },
      where,
      limit,
    );
    if (!listing.ok) return { ok: false, kind: listing.kind };
    const titles = new Map(listing.locations.map((location) => [location.resourceName, location.title]));
    const watched = savedFirstWhenOver(
      watchedLocationNames(row.metadata, listing.locations),
      savedLocationIn(listing.locations, saved)?.resourceName ?? null,
    );
    omitted = Math.max(0, watched.length - WAITING_LOCATIONS_MAX);
    targets = watched.slice(0, WAITING_LOCATIONS_MAX).map((locationName) => ({
      locationName,
      title: titles.get(locationName) || "Unnamed location",
    }));
  }

  const results = await Promise.allSettled(targets.map(async (target) => readPage(accessToken, target.locationName)));

  const locations: WatchedLocation<Page>[] = [];
  const failures: GoogleFailureKind[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      locations.push({ ...targets[index], page: result.value });
      return;
    }
    // A token Google refused fails every location alike: the whole answer goes
    // to the caller's flag-and-retry path, never a quiet partial count.
    if (isExpiredTokenFailure(result.reason) || googleFailureKind(result.reason) === "reconnect") throw result.reason;
    failures.push(classifyGoogleFailure(result.reason, where));
  });
  return { ok: true, locations, omitted, failures };
}

/** The business name Settings saved beside the location (the location route), or null. */
function savedTitle(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const { locationTitle } = metadata as Record<string, unknown>;
  return typeof locationTitle === "string" && locationTitle.trim() !== "" ? locationTitle.trim() : null;
}
