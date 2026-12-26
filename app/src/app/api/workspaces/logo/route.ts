import type { Prisma } from "@prisma/client";
import { put } from "@vercel/blob";
import { NextResponse } from "next/server";

import { ownerTransaction } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { requireOwnerContext, type WorkspaceContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import {
  LOGO_CHANGES_PER_HOUR,
  LOGO_EMPTY_MESSAGE,
  LOGO_LIMIT_REASON,
  LOGO_MAX_BYTES,
  LOGO_REMOVE_FAILED_MESSAGE,
  LOGO_SAVE_FAILED_MESSAGE,
  LOGO_TOO_LARGE_MESSAGE,
} from "@/lib/workspaceLogo";
import { BLOB_DELETE_TIMEOUT_MS } from "@/server/jobs/mediaBlob";
import { deleteBlobsWithTimeout } from "@/server/jobs/pendingBlobDeletion";
import { LogoRejectedError, logoBlobPath, normalizeLogo, readBodyAtMost } from "@/server/workspaceLogo";

/**
 * The workspace's report logo (18b), for its owners. POST takes the picture as
 * the raw request body; DELETE removes it. The logo is not a MediaItem, so it
 * never shows in Media, counts toward storage or meets the retention sweep.
 *
 * Order: the file is stored before the database write, and a replaced or
 * removed file is queued in PendingBlobDeletion in the same transaction that
 * changes Workspace.logoUrl, for the hourly drain to delete. So the old file
 * is never gone while the workspace still points at it, and a failed write
 * cleans up the file it just stored.
 *
 * The active workspace is a cookie every tab shares, so the Settings control
 * sends the workspace its page was rendered for as `?workspaceId=` (the body
 * is the picture). A mismatch is a 409 with the library's sentence, checked
 * before the body is read; an absent id is refused too (F3), so a page that
 * does not send it is told to reload.
 */

async function gate(request: Request, upload = false): Promise<WorkspaceContext | Response> {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  // F3: required, so a page that does not send it is told to reload.
  const refusal = renderedWorkspaceRefusal(
    new URL(request.url).searchParams.get("workspaceId") ?? undefined,
    contextOrError,
  );
  if (refusal) return refusal;
  // P1: a new logo needs the plan feature, checked before the rate limit counts the attempt.
  // Removing one is always allowed.
  if (upload) {
    const notIncluded = planFeatureResponse(contextOrError.workspace, "monthlyReportEmail");
    if (notIncluded) return notIncluded;
  }
  const limit = await checkRateLimit({
    userId: contextOrError.user.id,
    route: "workspaces/logo",
    limit: LOGO_CHANGES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    failClosed: true,
  });
  if (limit.unavailable) return limitUncheckedResponse();
  if (!limit.allowed) {
    return tooManyTriesResponse(limit, LOGO_LIMIT_REASON);
  }
  return contextOrError;
}

/**
 * Locks the workspace row and points it at `logoUrl`, queueing the file it
 * pointed at before. The row lock makes two changes at once take turns, so
 * each queues the file the other saved and none is left behind. Throws when
 * the workspace is gone.
 * R79-O: with `shown` (the logo the page showed), a stored logo that is
 * another one is left alone and returned, so a stale page never removes a
 * co-owner's newer logo.
 */
async function swapLogo(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  logoUrl: string | null,
  shown?: string,
): Promise<{ changedTo: string } | null> {
  const rows = await tx.$queryRaw<{ logoUrl: string | null }[]>`
    SELECT "logoUrl" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
  if (rows.length === 0) throw new Error("Workspace not found");
  const previous = rows[0].logoUrl;
  if (previous === logoUrl) return null;
  if (shown !== undefined && previous !== null && previous !== shown) return { changedTo: previous };
  if (previous) await tx.pendingBlobDeletion.create({ data: { url: previous } });
  await tx.workspace.update({ where: { id: workspaceId }, data: { logoUrl } });
  return null;
}

/** R79-O: Remove pressed on a page whose logo was replaced since (a co-owner, or an upload whose answer was lost). */
export const LOGO_CHANGED_MESSAGE =
  "The logo changed since this page loaded, so it was not removed. The current logo is shown now; remove it if you meant to.";

/** A file stored for a write that then failed: deleted now, or queued for the drain. */
async function discardStoredFile(url: string, workspaceId: string) {
  try {
    await deleteBlobsWithTimeout(url, BLOB_DELETE_TIMEOUT_MS);
    return;
  } catch (error) {
    logger.warn("[logo] Couldn't delete the unsaved logo file; queueing it", { workspaceId, error });
  }
  try {
    await prisma.pendingBlobDeletion.create({ data: { url } });
  } catch (error) {
    logger.error("[logo] Couldn't queue the unsaved logo file; it is left in storage", { workspaceId, url, error });
  }
}

export async function POST(request: Request): Promise<Response> {
  const contextOrError = await gate(request, true);
  if (contextOrError instanceof Response) return contextOrError;
  const workspaceId = contextOrError.workspace.id;

  const body = await readBodyAtMost(request, LOGO_MAX_BYTES);
  if (!body.ok) {
    return body.reason === "too_large"
      ? NextResponse.json({ error: LOGO_TOO_LARGE_MESSAGE }, { status: 413 })
      : NextResponse.json({ error: LOGO_EMPTY_MESSAGE }, { status: 400 });
  }

  let png: Buffer;
  try {
    png = await normalizeLogo(body.bytes);
  } catch (error) {
    if (error instanceof LogoRejectedError) return NextResponse.json({ error: error.message }, { status: 400 });
    throw error;
  }

  let url: string;
  try {
    const blob = await put(logoBlobPath(), png, {
      access: "public",
      contentType: "image/png",
      addRandomSuffix: false,
    });
    url = blob.url;
  } catch (error) {
    logger.error("[logo] Couldn't store the logo file", { workspaceId, error });
    return NextResponse.json({ error: LOGO_SAVE_FAILED_MESSAGE }, { status: 500 });
  }

  try {
    const refused = await ownerTransaction(contextOrError, (tx) => swapLogo(tx, workspaceId, url));
    if (refused instanceof NextResponse) {
      await discardStoredFile(url, workspaceId);
      return refused;
    }
  } catch (error) {
    logger.error("[logo] Couldn't save the logo address", { workspaceId, error });
    await discardStoredFile(url, workspaceId);
    return NextResponse.json({ error: LOGO_SAVE_FAILED_MESSAGE }, { status: 500 });
  }
  return NextResponse.json({ logoUrl: url });
}

/**
 * Removes the logo. R79-O: the body's `logoUrl` is the logo the page shows;
 * if another one is stored now, 409 LOGO_CHANGED with that logo, and nothing
 * changes. No body (a page open across the release): removed as before.
 */
export async function DELETE(request: Request): Promise<Response> {
  const contextOrError = await gate(request);
  if (contextOrError instanceof Response) return contextOrError;
  const workspaceId = contextOrError.workspace.id;
  const body = (await readJsonObject(request)) ?? {};
  if (body.logoUrl !== undefined && (typeof body.logoUrl !== "string" || body.logoUrl === "")) {
    return NextResponse.json({ error: "Reload this page, then remove the logo again." }, { status: 400 });
  }
  const shown = typeof body.logoUrl === "string" ? body.logoUrl : undefined;

  let changed: { changedTo: string } | NextResponse | null;
  try {
    changed = await ownerTransaction(contextOrError, (tx) => swapLogo(tx, workspaceId, null, shown));
  } catch (error) {
    logger.error("[logo] Couldn't remove the logo", { workspaceId, error });
    return NextResponse.json({ error: LOGO_REMOVE_FAILED_MESSAGE }, { status: 500 });
  }
  if (changed instanceof NextResponse) return changed;
  if (changed) {
    return NextResponse.json({ error: LOGO_CHANGED_MESSAGE, code: "LOGO_CHANGED", logoUrl: changed.changedTo }, { status: 409 });
  }
  return NextResponse.json({ logoUrl: null });
}
