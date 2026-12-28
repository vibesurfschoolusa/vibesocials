import { NextResponse } from "next/server";

import { checkRateLimit } from "@/lib/rateLimit";
import { askWindowStart } from "@/lib/reviewAsk";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { readNewReviewCount } from "@/server/newReviewCounts";

export type { NewReviewCountAnswer } from "@/server/newReviewCounts";

export const dynamic = "force-dynamic";

/**
 * GET /api/reviews/new-count: the new Google reviews of the last 30 days, for
 * "Ask for a review": at every watched location for an owner, at the saved one
 * for a member (as everywhere members read reviews).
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
  const window = { start: askWindowStart(now.getTime()), end: now };
  return NextResponse.json(await readNewReviewCount(context.workspace.id, context.role, window));
}
