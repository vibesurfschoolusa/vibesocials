import { NextResponse } from "next/server";

import { ownerTransaction } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { generateInviteToken } from "@/lib/inviteToken";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import {
  REVIEW_LINK_CREATE_LIMIT_REASON,
  REVIEW_LINK_CREATES_PER_HOUR,
  reviewLinkUrl,
} from "@/lib/reviewLink";
import { openSecret, sealSecret } from "@/lib/tokenCrypto";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { clientLinkCreateRefusal, clientLinkPanelStatus } from "@/server/clientLinkPanelStatus";
import { requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal, type ActiveWorkspace } from "@/lib/workspaceChanged";
import { unconfirmedOwnerRefusal } from "@/lib/confirmedOwner";

/**
 * The workspace's client review link (2026-11-10), for its owners only. Built
 * like the upload link's owner routes (api/workspaces/upload-link/route.ts):
 * the raw token is kept sealed so an owner can copy the address again; a member
 * gets the owner gate's 403 and never sees it.
 *
 * The active workspace is a cookie every tab shares, so the Queue page sends
 * the workspace it is showing (GET: `?workspaceId=`, POST and DELETE: a
 * `{ workspaceId }` body). A mismatch is a 409 with the library's sentence, so
 * an owner with two workspaces in two tabs cannot copy, replace or turn off the
 * wrong one's link. A change without the id is refused (F3); a read without it
 * is answered as before.
 */

/**
 * GET's check: a read without the id is answered as before. POST and DELETE
 * require it (F3, lib/workspaceChanged.ts renderedWorkspaceRefusal).
 */
function readMismatch(sent: string | null, context: ActiveWorkspace): Response | null {
  return sent === null ? null : renderedWorkspaceRefusal(sent, context);
}

/** A POST or DELETE body; an empty or non-JSON body carries nothing. */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  return (await readJsonObject(request)) ?? {};
}

/**
 * R79-P: the panel showed an older link (or none) while a co-owner made a
 * newer one, which may already be with the client: it is left on, and the
 * panel reads the link again.
 */
export const REVIEW_LINK_REPLACED_MESSAGE =
  "A newer client review link was made in the meantime, and it still works. Check the link shown now, then try again if you meant to.";
const replacedAnswer = () =>
  NextResponse.json({ error: REVIEW_LINK_REPLACED_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });
const RELOAD_TO_CHANGE_TEXT = "Reload this page, then try again.";

type LinkRow = {
  id: string;
  tokenSealed: string;
  lastUsedAt: Date | null;
  createdAt: Date;
};

function toLinkDto(row: LinkRow, workspaceId: string) {
  let url: string | null = null;
  try {
    url = reviewLinkUrl(process.env.NEXTAUTH_URL, openSecret(row.tokenSealed));
  } catch (error) {
    // A changed encryption key: Replace makes a new link.
    logger.error("[review-link] Couldn't open the sealed link token", { error, workspaceId });
  }
  return {
    // R79-P: the panel sends it back, so it acts only on the link it shows.
    id: row.id,
    url,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function GET(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const workspaceId = contextOrError.workspace.id;
  const mismatch = readMismatch(new URL(request.url).searchParams.get("workspaceId"), contextOrError);
  if (mismatch) return mismatch;

  const link = await prisma.workspaceReviewLink.findFirst({
    where: { workspaceId, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });
  return NextResponse.json({ link: link ? toLinkDto(link, workspaceId) : null, ...clientLinkPanelStatus(contextOrError.workspace) });
}

/**
 * Create the link, or replace it: the old one is revoked in the same
 * transaction, under a per-workspace advisory lock, so two at once still leave
 * exactly one active link. R79-P: with `replacesId` (the link the panel shows,
 * or null for none) a different live link is never revoked: 409 LINK_REPLACED.
 * Without it: any live link is replaced, as before.
 */
export async function POST(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const context = contextOrError;
  const workspaceId = context.workspace.id;
  const body = await readBody(request);
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (mismatch) return mismatch;
  const replacesId = body.replacesId;
  if (replacesId !== undefined && replacesId !== null && (typeof replacesId !== "string" || replacesId === "")) {
    return NextResponse.json({ error: RELOAD_TO_CHANGE_TEXT }, { status: 400 });
  }
  // GG2 review: no new link while the workspace is blocked (it would answer "not active").
  const blocked = clientLinkCreateRefusal(context.workspace);
  if (blocked) return NextResponse.json({ error: blocked, code: "WORKSPACE_BLOCKED" }, { status: 403 });
  const notIncluded = planFeatureResponse(context.workspace, "clientLinks");
  if (notIncluded) return notIncluded;
  const unconfirmed = await unconfirmedOwnerRefusal(context.user, context.workspace.id, "review");
  if (unconfirmed) return unconfirmed;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/review-link",
    limit: REVIEW_LINK_CREATES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit, REVIEW_LINK_CREATE_LIMIT_REASON);
  }

  const { raw, hash } = generateInviteToken();

  let link;
  try {
    link = await ownerTransaction(context, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-review-link:${workspaceId}`}))`;
      if (replacesId !== undefined) {
        const newer = await tx.workspaceReviewLink.findFirst({
          where: { workspaceId, revokedAt: null, ...(replacesId ? { id: { not: replacesId } } : {}) },
          select: { id: true },
        });
        if (newer) return null;
      }
      await tx.workspaceReviewLink.updateMany({
        where: { workspaceId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return tx.workspaceReviewLink.create({
        data: {
          workspaceId,
          tokenHash: hash,
          tokenSealed: sealSecret(raw),
          createdById: context.user.id,
        },
      });
    });
  } catch (error) {
    logger.error("[POST /api/workspaces/review-link] Unexpected error", {
      error,
      workspaceId,
      userId: context.user.id,
    });
    return NextResponse.json({ error: "Couldn't make the link. Try again." }, { status: 500 });
  }

  if (link instanceof NextResponse) return link;
  if (link === null) return replacedAnswer();
  return NextResponse.json({ link: toLinkDto(link, workspaceId) });
}

/**
 * Turn the link off. Idempotent: with nothing active it still answers ok.
 * R79-P: with `id` (the link the panel shows) only that link goes off; if a
 * newer one is live instead, 409 LINK_REPLACED. Without it: any live link.
 */
export async function DELETE(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const workspaceId = contextOrError.workspace.id;
  const body = await readBody(request);
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (mismatch) return mismatch;
  if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
    return NextResponse.json({ error: RELOAD_TO_CHANGE_TEXT }, { status: 400 });
  }

  const revoked = await ownerTransaction(contextOrError, (tx) =>
    tx.workspaceReviewLink.updateMany({
      where: { ...(typeof body.id === "string" ? { id: body.id } : {}), workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
  if (revoked instanceof NextResponse) return revoked;
  if (typeof body.id === "string" && revoked.count === 0) {
    const live = await prisma.workspaceReviewLink.findFirst({ where: { workspaceId, revokedAt: null }, select: { id: true } });
    if (live) return replacedAnswer();
  }
  return NextResponse.json({ ok: true });
}
