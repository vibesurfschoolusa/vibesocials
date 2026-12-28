import { NextResponse } from "next/server";

import { parseAutoFillSettings, parsePictureSettings } from "@/lib/autoFill";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { readPostingSlots } from "@/lib/postingSlots";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { getWorkspaceContext, isWorkspaceOwner, requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { autoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";

/**
 * Weekly auto-fill settings. GET (any member) answers what the Settings card
 * draws; PUT (owner) saves it. Turning it on records who did, because the run
 * books posts as that person and stops once they are no longer an owner. A PUT
 * without `enabled` is the switch "When photos run out" or its color alone: it
 * can't start, stop or hand over auto-fill, whatever an old page believes.
 */

export const AUTO_FILL_NO_TIMES_MESSAGE = "Add at least one posting time first (Settings, Posting times).";

export async function GET(request: Request) {
  const context = await getWorkspaceContext();
  if (!context) return signedOutResponse();
  const sent = new URL(request.url).searchParams.get("workspaceId");
  const mismatch = sent === null ? null : renderedWorkspaceRefusal(sent, context);
  if (mismatch) return mismatch;

  return NextResponse.json(await autoFillSettingsAnswer(context.workspace));
}

export async function PUT(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const context = contextOrError;
  if (!body) return invalidJsonBodyResponse();
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, context);
  if (mismatch) return mismatch;
  const blocked = accessBlockResponse(context);
  if (blocked) return blocked;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "auto-fill/settings",
    limit: 20,
    windowMs: 10 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const workspaceId = context.workspace.id;
  if (body.enabled === undefined && (body.picturePosts !== undefined || body.brandColor !== undefined)) {
    const pictures = parsePictureSettings(body);
    if (!pictures.ok) return NextResponse.json({ error: pictures.error }, { status: 400 });
    const { picturePosts, brandColor } = pictures.value;
    // As below: turning off never needs the feature.
    const notIncluded = picturePosts ? planFeatureResponse(context.workspace, "autoFill") : null;
    if (notIncluded) return notIncluded;
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        ...(picturePosts === undefined ? {} : { autoFillPicturePosts: picturePosts }),
        ...(brandColor === undefined ? {} : { brandColor }),
      },
    });
    return NextResponse.json(await autoFillSettingsAnswer(context.workspace));
  }

  const parsed = parseAutoFillSettings(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const settings = parsed.value;

  // Turning it off never needs the feature: a downgraded owner must be able to stop it.
  if (settings.enabled) {
    const notIncluded = planFeatureResponse(context.workspace, "autoFill");
    if (notIncluded) return notIncluded;
  }

  const current = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { autoFillEnabledAt: true, autoFillUserId: true, postingSlots: true },
  });
  if (settings.enabled && readPostingSlots(current?.postingSlots).length === 0) {
    return NextResponse.json({ error: AUTO_FILL_NO_TIMES_MESSAGE }, { status: 400 });
  }

  let enabledAt: Date | null = null;
  let userId: string | undefined;
  if (settings.enabled) {
    enabledAt = current?.autoFillEnabledAt ?? new Date();
    // The earlier owner keeps the run while they are still an owner; otherwise saving hands it to the caller.
    const earlierStillOwns =
      current?.autoFillEnabledAt != null &&
      current.autoFillUserId != null &&
      (await isWorkspaceOwner(current.autoFillUserId, workspaceId));
    if (!earlierStillOwns) userId = context.user.id;
  }

  await prisma.workspace.update({
    where: { id: workspaceId },
    data: {
      autoFillEnabledAt: enabledAt,
      ...(userId ? { autoFillUserId: userId } : {}),
      autoFillTimeZone: settings.timeZone,
      autoFillPlatforms: settings.platforms,
      autoFillIncludeChildren: settings.includeChildren,
      // Left out by the page: the stored value stays.
      ...(settings.brandColor === undefined ? {} : { brandColor: settings.brandColor }),
    },
  });

  return NextResponse.json(await autoFillSettingsAnswer(context.workspace));
}
