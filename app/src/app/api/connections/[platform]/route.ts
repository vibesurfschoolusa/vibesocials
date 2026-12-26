import { after, NextRequest, NextResponse } from "next/server";

import { getWorkspaceContext, requireOwnerContext } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { platformLabel } from "@/lib/platforms";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { Platform, type Prisma } from "@prisma/client";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { disconnectDeletes } from "@/server/connections/disconnectDeletes";
import { connectionsBeingRemoved, revokeAtPlatform, revokesAfterRemoval } from "@/server/connections/revokeAtPlatform";

interface PlatformRouteContext {
  params: Promise<{ platform: string }> | { platform: string };
}

/**
 * GET /api/connections/[platform]
 * Reports whether the active WORKSPACE has a connection for the given
 * platform (Team Workspaces — member-readable, same as the collection GET;
 * design §1: "View connection health" is member-readable). Used by
 * post-creation UI to conditionally show per-platform settings.
 */
export async function GET(request: NextRequest, context: PlatformRouteContext) {
  const wsContext = await getWorkspaceContext();

  if (!wsContext) {
    return signedOutResponse();
  }

  // R32 publishing L1: the page's workspace, never the one another tab switched to.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), wsContext);
  if (workspaceRefusal) return workspaceRefusal;

  // In Next.js 15+, params might be a Promise
  const params = await Promise.resolve(context.params);
  const platformParam = params.platform;
  const allPlatforms = Object.values(Platform) as string[];

  if (!allPlatforms.includes(platformParam)) {
    return NextResponse.json({
      error: "Unknown platform",
      received: platformParam,
      expected: allPlatforms,
    }, { status: 400 });
  }

  const platform = platformParam as Platform;

  try {
    const connection = await prisma.socialConnection.findFirst({
      where: {
        workspaceId: wsContext.workspace.id,
        platform,
      },
      select: { id: true },
    });

    return NextResponse.json({ connected: Boolean(connection) });
  } catch (error) {
    logger.error("[GET /api/connections/[platform]] Unexpected error", {
      error,
      workspaceId: wsContext.workspace.id,
      platform: platformParam,
    });
    return NextResponse.json(
      { error: "Failed to check connection status" },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/connections/[platform]
 * Disconnects the active workspace's connection for the given platform.
 * Owner-only (Team Workspaces — design §1: "Connect / disconnect / switch
 * platform accounts" is owner-only).
 *
 * Publish history survives: PostJobResult.socialConnectionId is `onDelete:
 * SetNull` (2026-11-01 audit), so Activity / Publish health keep every past
 * result — they just no longer point at a connection.
 *
 * The body carries `{ workspaceId }`, the workspace the Settings page was
 * rendered for (F3): the active workspace is one cookie for every tab, so a
 * Disconnect or Switch account in a stale tab must not remove another
 * workspace's account.
 *
 * R79-O: with `connectionId` (the connection the page shows) only that one is
 * deleted, with its numbers; if another account was connected since (a
 * client through /c), 409 CONNECTION_REPLACED and nothing is deleted. Without
 * it (a page open across the release): whichever is connected, as before.
 *
 * R100-V: a YouTube connection's results lose their video id and link in the
 * same transaction, and once it commits the old token is revoked at Google or
 * TikTok unless another live connection may share the grant
 * (server/connections/revokeAtPlatform.ts). Switch account disconnects here
 * first, so it revokes the old account the same way.
 */
export async function DELETE(request: NextRequest, context: PlatformRouteContext) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const sentBody = await readJsonObject(request);
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const { workspace } = contextOrError;

  const body = sentBody ?? {};
  const refusal = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (refusal) {
    return refusal;
  }
  if (body.connectionId !== undefined && (typeof body.connectionId !== "string" || body.connectionId === "")) {
    return NextResponse.json({ error: "Reload this page, then disconnect again." }, { status: 400 });
  }
  const connectionId = typeof body.connectionId === "string" ? body.connectionId : null;

  // In Next.js 15+, params might be a Promise
  const params = await Promise.resolve(context.params);
  const platformParam = params.platform;
  const allPlatforms = Object.values(Platform) as string[];

  console.log('[DELETE /api/connections/[platform]]', {
    platformParam,
    allPlatforms,
    isValid: allPlatforms.includes(platformParam),
  });

  if (!allPlatforms.includes(platformParam)) {
    return NextResponse.json({
      error: "Unknown platform",
      received: platformParam,
      expected: allPlatforms,
    }, { status: 400 });
  }

  const platform = platformParam as Platform;

  try {
    // The numbers and unfinished choices go with the connection (disconnectDeletes).
    const numbers = (db: Prisma.TransactionClient | typeof prisma) => disconnectDeletes(db, workspace.id, platform);
    const where = connectionId === null ? { workspaceId: workspace.id, platform } : { id: connectionId, workspaceId: workspace.id, platform };

    // One platform has one connection, so another live row (with an id) is an
    // account connected since: it and its numbers are left alone.
    const outcome = await prisma.$transaction(async (tx) => {
      // R100-V: the tokens are the deleted row's, read in its transaction.
      const removing = await connectionsBeingRemoved(tx, where);
      const { count } = await tx.socialConnection.deleteMany({ where });
      if (count === 0 && connectionId !== null) {
        const live = await tx.socialConnection.findFirst({ where: { workspaceId: workspace.id, platform }, select: { id: true } });
        if (live) return null;
      }
      for (const remove of numbers(tx)) await remove;
      return { count, revokes: await revokesAfterRemoval(tx, removing) };
    });
    if (outcome === null) {
      return NextResponse.json(
        {
          error: `${platformLabel(platform)} was connected again since this page loaded, so nothing was disconnected. Check the account shown now, then disconnect it if you meant to.`,
          code: "CONNECTION_REPLACED",
        },
        { status: 409 },
      );
    }
    // Best effort, after the answer: it never fails or undoes the disconnect.
    const { revokes } = outcome;
    after(() => revokeAtPlatform(revokes));
    return NextResponse.json({ ok: true, deletedCount: outcome.count }, { status: 200 });
  } catch (error) {
    logger.error("[DELETE /api/connections/[platform]] Unexpected error", {
      error,
      workspaceId: workspace.id,
      platform: platformParam,
    });
    return NextResponse.json(
      { error: "Failed to disconnect platform" },
      { status: 500 },
    );
  }
}
