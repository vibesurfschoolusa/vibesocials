import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { checkRateLimit } from "@/lib/rateLimit";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { parseDurationSec, parseVideoFrames } from "@/lib/videoFrames";
import { getWorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { accessBlockResponse } from "@/lib/workspaceStatus";

import { MEDIA_GONE_TEXT } from "../route";

interface FramesRouteContext {
  params: Promise<{ id: string }> | { id: string };
}

/**
 * PUT /api/media/[id]/frames — stores a video's still frames and length
 * (weekly auto-fill). The background planner cannot decode video, so the
 * browser captures the frames (as the composer does for captions) and sends
 * them here, or says the capture failed so the Media page stops retrying.
 * Any member of the workspace may send them for a video that has none yet
 * (no stills and no failed capture stored).
 * Red team 2026-12-24: the AI picks and captions a video from these stills,
 * so replacing stored ones is left to the person who added the video and to
 * owners. A photo, a deleted file and another workspace's file all answer the
 * same 404.
 */
export async function PUT(request: Request, context: FramesRouteContext) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const body = await readJsonObject(request);
  const workspaceContext = await getWorkspaceContext();
  if (!workspaceContext) return signedOutResponse();
  if (!body) return invalidJsonBodyResponse();

  const workspaceRefusal = renderedWorkspaceRefusal(body.workspaceId, workspaceContext);
  if (workspaceRefusal) return workspaceRefusal;

  const blocked = accessBlockResponse(workspaceContext);
  if (blocked) return blocked;

  // One call per video the page captures; 60 covers a large "Add many" batch.
  const rateLimit = await checkRateLimit({
    userId: workspaceContext.user.id,
    route: "media/frames",
    limit: 60,
    windowMs: 10 * 60 * 1000,
  });
  if (!rateLimit.allowed) return tooManyTriesResponse(rateLimit);

  const captureFailed = body.captureFailed === true;
  let frames: string[] = [];
  let durationSec: number | null = null;
  if (!captureFailed) {
    const parsedFrames = parseVideoFrames(body.frames);
    const parsedDuration = parseDurationSec(body.durationSec);
    if (parsedFrames === "invalid" || parsedFrames.length === 0) {
      return NextResponse.json({ error: "frames must be at most 3 small JPEG images" }, { status: 400 });
    }
    if (parsedDuration === "invalid") {
      return NextResponse.json({ error: "durationSec must be a number of seconds above 0" }, { status: 400 });
    }
    frames = parsedFrames;
    durationSec = parsedDuration;
  }

  const { id } = await Promise.resolve(context.params);
  const workspaceId = workspaceContext.workspace.id;
  const data = captureFailed
    ? { frames: Prisma.DbNull, durationSec: null, captureFailedAt: new Date() }
    : { frames, durationSec, captureFailedAt: null };
  // Under the row lock the Media delete and the retention sweep take: they
  // remove the stills when they mark the file deleted, so stills written after
  // that would outlive the file.
  const saved = await prisma.$transaction(async (tx): Promise<boolean | "not-yours"> => {
    await tx.$executeRaw`SELECT id FROM "MediaItem" WHERE id = ${id} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
    const item = await tx.mediaItem.findFirst({
      where: { id, workspaceId, deletedAt: null },
      select: { id: true, mimeType: true, userId: true },
    });
    if (!item || !item.mimeType.startsWith("video/")) return false;
    if (workspaceContext.role !== "owner" && item.userId !== workspaceContext.user.id) {
      // A failed capture counts too: its owner saw it fail, and stills put on
      // it would take it into auto-fill unseen.
      const stored = await tx.mediaVideoFrames.findFirst({
        where: { mediaItemId: id },
        select: { mediaItemId: true },
      });
      if (stored) return "not-yours";
    }
    await tx.mediaVideoFrames.upsert({
      where: { mediaItemId: id },
      create: { mediaItemId: id, workspaceId, ...data },
      update: data,
    });
    return true;
  });
  if (!saved) return NextResponse.json({ error: MEDIA_GONE_TEXT }, { status: 404 });
  if (saved === "not-yours") {
    return NextResponse.json(
      { error: "Only the person who added this video, or an owner, can replace its stills.", code: "NOT_YOUR_VIDEO" },
      { status: 403 },
    );
  }

  return NextResponse.json({ ok: true, autoFillFrames: captureFailed ? "failed" : "saved" });
}
