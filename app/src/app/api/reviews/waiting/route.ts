import { NextResponse } from "next/server";
import type { SocialConnection } from "@prisma/client";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { prisma } from "@/lib/db";
import { reviewsNeedingReply } from "@/lib/needsYou";
import { refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { flagIfTokenRejected, withGoogleTokenRetry } from "@/server/googleFailure";
import {
  fetchReviews,
  googleRefusedBody,
  refreshAccessToken,
  reviewsErrorBody,
  reviewsKindBody,
  savedLocationName,
  type ReviewsReader,
} from "@/server/googleReviews";
import { readWatchedReviews } from "@/server/watchedReviews";
import { googleRouteRateLimit } from "@/app/api/connections/google_business_profile/gbpLocations";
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
    const refusal = sent === null ? null : renderedWorkspaceRefusal(sent, context);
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
      const read = await readWatchedReviews({
        row,
        role,
        where: WHERE,
        // Lead decision (30 Nov): one page of the newest 50 (Google's largest
        // page), never the rest; an older unanswered review isn't this card's.
        readPage: (accessToken, locationName) => fetchReviews(accessToken, locationName, { newestFirst: true }),
      });
      if (!read.ok) {
        return NextResponse.json(reviewsKindBody(read.kind, WAITING_FAILED_MESSAGE, role, { subject: "account" }), {
          status: 500,
        });
      }
      const locations = read.locations.map(({ page, ...location }) => ({
        ...location,
        waiting: reviewsNeedingReply({ reviews: page }) ?? 0,
      }));
      return NextResponse.json(answer(locations, read.omitted, read.failures.length));
    });
  } catch (error: unknown) {
    const settled = await flagIfTokenRejected(error, used);
    const body = reviewsErrorBody(settled, WAITING_FAILED_MESSAGE, role, { where: WHERE });
    return NextResponse.json(body, { status: 500 });
  }
}

function answer(locations: WaitingLocation[], omitted: number, failed: number): WaitingAnswer {
  return { total: locations.reduce((sum, location) => sum + location.waiting, 0), locations, omitted, failed };
}
