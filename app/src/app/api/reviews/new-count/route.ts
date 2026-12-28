import { NextResponse } from "next/server";

import type { ListingProblem } from "@/lib/listingMetrics";
import { checkRateLimit } from "@/lib/rateLimit";
import { askWindowStart } from "@/lib/reviewAsk";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { readNewReviewCounts } from "@/server/newReviewCounts";

export const dynamic = "force-dynamic";

export type NewReviewCountAnswer =
  | { state: "none" }
  | { state: "problem"; problem: ListingProblem }
  | { state: "read"; count: number; atLeast: boolean };

/**
 * GET /api/reviews/new-count: the new Google reviews of the last 30 days at the
 * workspace's saved location, for "Ask for a review". Any member may read it.
 */
export async function GET(request: Request) {
  const context = await getWorkspaceContext();
  if (!context) return signedOutResponse();
  const refusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (refusal) return refusal;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "reviews/new-count",
    limit: 60,
    windowMs: 5 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const now = new Date();
  const answer = await readNewReviewCounts(context.workspace.id, [{ start: askWindowStart(now.getTime()), end: now }]);
  const body: NewReviewCountAnswer = answer.state === "read" ? { state: "read", ...answer.counts[0] } : answer;
  return NextResponse.json(body);
}
