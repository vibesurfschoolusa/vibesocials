import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { checkRateLimit } from "@/lib/rateLimit";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { reviewAskView } from "@/server/reviewAsks";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ askId: string }> };

/**
 * One limit for both changes to an entry. Neither checks pause, plan or email:
 * the reminder has already gone, and refusing to record it would offer a second
 * one; and the privacy page promises a customer's name goes at once.
 */
function changeLimit(userId: string) {
  return checkRateLimit({ userId, route: "reviews/ask-change", limit: 120, windowMs: 60 * 60 * 1000 });
}

/** PATCH /api/reviews/ask/[askId]: the reminder went ("reminded"), or none is wanted ("closed"). */
export async function PATCH(request: Request, { params }: RouteParams) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const { askId } = await params;
  const context = await getWorkspaceContext();
  if (!context) return signedOutResponse();
  if (!body) return invalidJsonBodyResponse();
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) return refusal;

  const rateLimit = await changeLimit(context.user.id);
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const { action } = body;
  if (action !== "reminded" && action !== "closed") {
    return NextResponse.json({ error: "This page is out of date. Reload it, then try again." }, { status: 400 });
  }

  const entry = { id: askId, workspaceId: context.workspace.id };
  // Only while unset, in one statement: pressed twice, or in two tabs, the first time stays.
  if (action === "reminded") {
    await prisma.reviewAsk.updateMany({ where: { ...entry, remindedAt: null }, data: { remindedAt: new Date() } });
  } else {
    await prisma.reviewAsk.updateMany({ where: { ...entry, closedAt: null }, data: { closedAt: new Date() } });
  }
  const ask = await prisma.reviewAsk.findFirst({ where: entry });
  if (!ask) return NextResponse.json({ error: "That name is no longer on the list." }, { status: 404 });
  return NextResponse.json({ ask: reviewAskView(ask) });
}

/** DELETE /api/reviews/ask/[askId]: takes the name off the list for good. */
export async function DELETE(request: Request, { params }: RouteParams) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const { askId } = await params;
  const context = await getWorkspaceContext();
  if (!context) return signedOutResponse();
  if (!body) return invalidJsonBodyResponse();
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) return refusal;

  const rateLimit = await changeLimit(context.user.id);
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  await prisma.reviewAsk.deleteMany({ where: { id: askId, workspaceId: context.workspace.id } });
  return NextResponse.json({ ok: true });
}
