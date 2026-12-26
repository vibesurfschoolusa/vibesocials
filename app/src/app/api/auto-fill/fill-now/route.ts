import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { inngest } from "@/lib/inngest";
import { readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { AUTO_FILL_RUN_EVENT } from "@/server/autoFill/run";

/**
 * POST /api/auto-fill/fill-now { workspaceId }: starts a run for the next 7
 * days and answers at once; the posts and the email follow in a few minutes.
 */

export const FILL_NOW_OFF_MESSAGE = "Turn on weekly auto-fill first.";
export const FILL_NOW_STARTED_MESSAGE = "Filling the next 7 days. You'll get an email in a few minutes.";
const FILL_NOW_FAILED_MESSAGE = "Couldn't start the fill. Nothing was booked. Try again in a minute.";

export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const sentBody = await readJsonObject(request);
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const context = contextOrError;
  const workspaceId = context.workspace.id;

  const mismatch = renderedWorkspaceRefusal((sentBody ?? {}).workspaceId, context);
  if (mismatch) return mismatch;
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "auto-fill/fill-now",
    limit: 3,
    windowMs: 24 * 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  // Without this the run would skip silently after a "Filling" answer.
  const notIncluded = planFeatureResponse(context.workspace, "autoFill");
  if (notIncluded) return notIncluded;

  const row = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { autoFillEnabledAt: true } });
  if (!row?.autoFillEnabledAt) return NextResponse.json({ error: FILL_NOW_OFF_MESSAGE }, { status: 409 });

  // Taken before the send: the run finds its row by "created at or after" this.
  const requestedAt = new Date().toISOString();
  try {
    await inngest.send({
      name: AUTO_FILL_RUN_EVENT,
      data: { workspaceId, kind: "now", requestedAt },
      id: `auto-fill/now/${workspaceId}/${requestedAt}`,
    });
  } catch (error) {
    logger.error("[POST /api/auto-fill/fill-now] Couldn't send the run event", { error, workspaceId });
    return NextResponse.json({ error: FILL_NOW_FAILED_MESSAGE }, { status: 500 });
  }
  return NextResponse.json({ ok: true, message: FILL_NOW_STARTED_MESSAGE }, { status: 202 });
}
