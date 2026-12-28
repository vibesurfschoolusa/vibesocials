import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { checkRateLimit } from "@/lib/rateLimit";
import { cleanFirstName } from "@/lib/reviewAsk";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { namesLocation, savedLocationName, type ReviewsReader } from "@/server/googleReviews";
import { reviewAskView } from "@/server/reviewAsks";

export const dynamic = "force-dynamic";

/**
 * The location as it is kept: the saved one, or for an owner any other too.
 * Anything else is null (the saved one), never a refusal: the message has gone.
 */
async function askedLocation(value: unknown, workspaceId: string, role: ReviewsReader): Promise<string | null> {
  if (typeof value !== "string" || value === "") return null;
  if (role === "owner" && namesLocation(value)) return value;
  const connection = await prisma.socialConnection.findFirst({
    where: { workspaceId, platform: "google_business_profile" },
    select: { metadata: true },
  });
  return savedLocationName(connection?.metadata) === value ? value : null;
}

/**
 * POST /api/reviews/ask: puts a first name on the workspace's list of people
 * asked for a review. Any member may: whoever did the job is the one the
 * customer remembers. The same name twice is two customers.
 */
export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const context = await getWorkspaceContext();
  if (!context) return signedOutResponse();
  if (!body) return invalidJsonBodyResponse();
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) return refusal;
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "reviews/ask",
    limit: 60,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const cleaned = cleanFirstName(body.firstName);
  if (!cleaned.ok) return NextResponse.json({ error: cleaned.error }, { status: 400 });

  const ask = await prisma.reviewAsk.create({
    data: {
      workspaceId: context.workspace.id,
      firstName: cleaned.name,
      askedById: context.user.id,
      locationName: await askedLocation(body.locationName, context.workspace.id, context.role),
    },
  });
  return NextResponse.json({ ask: reviewAskView(ask) }, { status: 201 });
}
