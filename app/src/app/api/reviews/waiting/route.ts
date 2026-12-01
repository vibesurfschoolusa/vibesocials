import { NextResponse } from "next/server";
import type { SocialConnection } from "@prisma/client";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { prisma } from "@/lib/db";
// The most locations one load counts (each is its own reviews fetch; the
// dashboard asks on every visit), shared with the card's line that says so.
import { WAITING_LOCATIONS_MAX, reviewsNeedingReply } from "@/lib/needsYou";
import { refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import {
  classifyGoogleFailure,
  flagIfTokenRejected,
  googleFailureKind,
  isExpiredTokenFailure,
  withGoogleTokenRetry,
} from "@/server/googleFailure";
import {
  fetchReviews,
  googleRefusedBody,
  refreshAccessToken,
  reviewsErrorBody,
  reviewsKindBody,
  savedLocationIn,
  savedLocationName,
  watchedLocationNames,
  type ReviewsReader,
} from "@/server/googleReviews";
import { googleRouteRateLimit, listGbpLocationsWithToken } from "@/app/api/connections/google_business_profile/gbpLocations";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { gbpDisconnectedBody } from "@/app/api/reviews/gbpDisconnected";

export const dynamic = "force-dynamic";

const WAITING_FAILED_MESSAGE = "Couldn't count your waiting Google reviews. Try again in a minute.";
const WHERE = "GET /api/reviews/waiting";


export interface WaitingLocation {
  locationName: string;
  title: string;
  waiting: number;
}

export interface WaitingAnswer {
  total: number;
  locations: WaitingLocation[];
  /** Watched locations past WAITING_LOCATIONS_MAX, not counted. */
  omitted: number;
  /** Counted locations whose reviews didn't load; they are left out of `locations`. */
  failed: number;
}

/**
 * GET /api/reviews/waiting - how many Google reviews wait for a reply (WA, 30
 * Nov: six reviews at a second location went unanswered for 11 days because
 * the card counted the saved location only). An owner's count covers every
 * location they watch (watchedLocationNames), the first WAITING_LOCATIONS_MAX
 * in listing order, each from one page of its newest 50 reviews. A member's
 * covers the saved location only (R25: an agency's Google login lists
 * other clients' locations too).
 */
export async function GET(request: Request) {
  let role: ReviewsReader = "member";
  // The row whose token the Google calls send: a token Google refuses is flagged with it.
  let used: SocialConnection | null = null;
  try {
    const context = await getWorkspaceContext();
    if (!context) return signedOutResponse();
    role = context.role;

    const sent = new URL(request.url).searchParams.get("workspaceId");
    const refusal = sent === null ? null : renderedWorkspaceRefusal(sent, context.workspace.id);
    if (refusal) return refusal;

    const limited = await googleRouteRateLimit(context.user.id, "reviews/waiting");
    if (limited) return limited;

    const connection = await prisma.socialConnection.findFirst({
      where: { workspaceId: context.workspace.id, platform: "google_business_profile" },
    });
    if (!connection) return NextResponse.json(gbpDisconnectedBody(role), { status: 404 });
    if (connection.needsReconnect) return NextResponse.json(googleRefusedBody(role), { status: 500 });

    const saved = savedLocationName(connection.metadata);
    if (role === "member" && !saved) return NextResponse.json(answer([], 0, 0));

    used = await refreshGoogleTokenEarly(connection, refreshAccessToken);
    if (!used.accessToken) return NextResponse.json(googleRefusedBody(role), { status: 500 });

    return await withGoogleTokenRetry(used, refreshAccessToken, async (row) => {
      used = row;
      const accessToken = row.accessToken ?? "";

      let targets: { locationName: string; title: string }[];
      let omitted = 0;
      if (role === "member") {
        targets = [{ locationName: saved ?? "", title: savedTitle(connection.metadata) ?? saved ?? "" }];
      } else {
        const listing = await listGbpLocationsWithToken(
          { id: row.id, accessToken, refreshToken: row.refreshToken ?? null, expiresAt: row.expiresAt },
          WHERE,
        );
        if (!listing.ok) {
          return NextResponse.json(reviewsKindBody(listing.kind, WAITING_FAILED_MESSAGE, role, { subject: "account" }), {
            status: 500,
          });
        }
        const titles = new Map(listing.locations.map((location) => [location.resourceName, location.title]));
        const watched = savedFirstWhenOver(
          watchedLocationNames(connection.metadata, listing.locations),
          savedLocationIn(listing.locations, saved)?.resourceName ?? null,
        );
        omitted = Math.max(0, watched.length - WAITING_LOCATIONS_MAX);
        targets = watched.slice(0, WAITING_LOCATIONS_MAX).map((locationName) => ({
          locationName,
          title: titles.get(locationName) || "Unknown Location",
        }));
      }

      const results = await Promise.allSettled(
        targets.map(async (target) => {
          // Lead decision (30 Nov): one page of the newest 50 (Google's largest
          // page), never the rest; an older unanswered review isn't this card's.
          const reviews = await fetchReviews(accessToken, target.locationName, { newestFirst: true });
          return reviewsNeedingReply({ reviews }) ?? 0;
        }),
      );

      const locations: WaitingLocation[] = [];
      let failed = 0;
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          locations.push({ ...targets[index], waiting: result.value });
          return;
        }
        // A token Google refused fails every location alike: the whole answer
        // goes to the flag-and-retry path below, never a quiet partial count.
        if (isExpiredTokenFailure(result.reason) || googleFailureKind(result.reason) === "reconnect") throw result.reason;
        classifyGoogleFailure(result.reason, WHERE);
        failed += 1;
      });
      return NextResponse.json(answer(locations, omitted, failed));
    });
  } catch (error: unknown) {
    const settled = await flagIfTokenRejected(error, used);
    const body = reviewsErrorBody(settled, WAITING_FAILED_MESSAGE, role, { where: WHERE });
    return NextResponse.json(body, { status: 500 });
  }
}

/**
 * Lead decision (WA fix round 1): over the limit, the workspace's saved
 * location (where its Google posts go) is always counted, first, then the
 * rest in listing order. Under it, the listing's order stays.
 */
function savedFirstWhenOver(watched: string[], saved: string | null): string[] {
  if (watched.length <= WAITING_LOCATIONS_MAX || !saved || !watched.includes(saved)) return watched;
  return [saved, ...watched.filter((name) => name !== saved)];
}

function answer(locations: WaitingLocation[], omitted: number, failed: number): WaitingAnswer {
  return { total: locations.reduce((sum, location) => sum + location.waiting, 0), locations, omitted, failed };
}

/** The business name Settings saved beside the location (the location route), or null. */
function savedTitle(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const { locationTitle } = metadata as Record<string, unknown>;
  return typeof locationTitle === "string" && locationTitle.trim() !== "" ? locationTitle.trim() : null;
}
