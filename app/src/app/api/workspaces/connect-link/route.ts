import { NextResponse } from "next/server";
import type { Platform } from "@prisma/client";

import {
  CONNECT_LINK_CREATES_PER_HOUR,
  CONNECT_LINK_CREATE_LIMIT_REASON,
  CONNECT_LINK_TTL_MS,
  configuredConnectLinkPlatforms,
  connectLinkUrl,
  parseConnectLinkPlatforms,
} from "@/lib/connectLink";
import { ownerTransaction } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { generateInviteToken } from "@/lib/inviteToken";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { openSecret, sealSecret } from "@/lib/tokenCrypto";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { clientLinkCreateRefusal, clientLinkPanelStatus } from "@/server/clientLinkPanelStatus";
import { isWorkspaceOwner, requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal, type ActiveWorkspace } from "@/lib/workspaceChanged";
import { unconfirmedOwnerRefusal } from "@/lib/confirmedOwner";

/**
 * The workspace's client connect link (2026-11-11), for its owners only.
 * Built like the review link's owner routes (api/workspaces/review-link): the
 * raw token is kept sealed so an owner can copy the address again; a member
 * gets the owner gate's 403 and never sees it. The Settings group sends the
 * workspace it shows (GET `?workspaceId=`, POST and DELETE in the body), so a
 * second tab on another workspace cannot change the wrong one's link.
 * Nothing is sent to any platform when a link is created or revoked.
 */

/**
 * GET's check: a read without the id is answered as before. POST and DELETE
 * require it (F3, lib/workspaceChanged.ts renderedWorkspaceRefusal).
 */
function readMismatch(sent: string | null, context: ActiveWorkspace): Response | null {
  return sent === null ? null : renderedWorkspaceRefusal(sent, context);
}

type LinkRow = {
  id: string;
  tokenSealed: string;
  platforms: Platform[];
  expiresAt: Date;
  lastUsedAt: Date | null;
  createdAt: Date;
};

function toLinkDto(row: LinkRow, workspaceId: string) {
  let url: string | null = null;
  try {
    url = connectLinkUrl(process.env.NEXTAUTH_URL, openSecret(row.tokenSealed));
  } catch (error) {
    // A changed encryption key: creating a new link fixes it.
    logger.error("[connect-link] Couldn't open the sealed link token", { error, workspaceId });
  }
  return {
    // R78-E: Turn off sends it back, so only the link the panel shows goes off.
    id: row.id,
    url,
    platforms: row.platforms,
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * GET → `{ link, available }`: the working link (or null) and the platforms this site can offer;
 * P1: plus `pausedByPlan: true` when the plan does not include client links;
 * R21: or `workspaceBlocked` (a sentence) when the workspace is paused or its plan has ended.
 */
export async function GET(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const workspaceId = contextOrError.workspace.id;
  const mismatch = readMismatch(new URL(request.url).searchParams.get("workspaceId"), contextOrError);
  if (mismatch) return mismatch;

  const row = await prisma.workspaceConnectLink.findFirst({
    where: { workspaceId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  // A link acts as its creator, so once they are no longer an owner it works
  // for no visitor (server/connectLink/link.ts): show it as no link at all.
  const link = row && (await isWorkspaceOwner(row.createdById, workspaceId)) ? row : null;
  return NextResponse.json({
    link: link ? toLinkDto(link, workspaceId) : null,
    available: configuredConnectLinkPlatforms(),
    ...clientLinkPanelStatus(contextOrError.workspace),
  });
}

/** R79-O: Create or Replace pressed on a panel that does not show the live link. */
export const CONNECT_LINK_NEWER_MESSAGE =
  "A newer link was made since this page loaded, and it still works. Check the link shown now, then replace it if you meant to.";

/**
 * POST { platforms, workspaceId?, replacesId? } → a new link offering those
 * platforms for 14 days. The old one is revoked in the same transaction, under
 * a per-workspace advisory lock, so two at once still leave one active link.
 * R79-O: `replacesId` is the link the panel shows (null: none). If the live
 * link, as GET would show it, is another one, 409 LINK_REPLACED and nothing is
 * revoked, so a stale panel never turns off a co-owner's newer link. Without
 * it (a page open across the release): any live link is replaced, as before.
 */
export async function POST(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const context = contextOrError;
  const workspaceId = context.workspace.id;
  const body = (await readJsonObject(request)) ?? {};
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (mismatch) return mismatch;
  // GG2 review: no new link while the workspace is blocked (it would answer "not active").
  const blocked = clientLinkCreateRefusal(context.workspace);
  if (blocked) return NextResponse.json({ error: blocked, code: "WORKSPACE_BLOCKED" }, { status: 403 });
  const notIncluded = planFeatureResponse(context.workspace, "clientLinks");
  if (notIncluded) return notIncluded;
  const unconfirmed = await unconfirmedOwnerRefusal(context.user, context.workspace.id, "connect");
  if (unconfirmed) return unconfirmed;

  const parsed = parseConnectLinkPlatforms(body.platforms);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const pinned = "replacesId" in body;
  if (pinned && body.replacesId !== null && (typeof body.replacesId !== "string" || body.replacesId === "")) {
    return NextResponse.json({ error: "Reload this page, then make the link again." }, { status: 400 });
  }

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/connect-link",
    limit: CONNECT_LINK_CREATES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit, CONNECT_LINK_CREATE_LIMIT_REASON);
  }

  const { raw, hash } = generateInviteToken();

  let link;
  try {
    link = await ownerTransaction(context, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-connect-link:${workspaceId}`}))`;
      const now = new Date();
      if (pinned) {
        const live = await tx.workspaceConnectLink.findFirst({
          where: { workspaceId, revokedAt: null, expiresAt: { gt: now } },
          orderBy: { createdAt: "desc" },
          select: { id: true, createdById: true },
        });
        // GET hides a link whose maker is no longer an owner, so it counts as none shown.
        if (live && live.id !== body.replacesId && (await isWorkspaceOwner(live.createdById, workspaceId))) return null;
      }
      await tx.workspaceConnectLink.updateMany({
        where: { workspaceId, revokedAt: null },
        data: { revokedAt: now },
      });
      return tx.workspaceConnectLink.create({
        data: {
          workspaceId,
          tokenHash: hash,
          tokenSealed: sealSecret(raw),
          createdById: context.user.id,
          platforms: parsed.platforms,
          expiresAt: new Date(now.getTime() + CONNECT_LINK_TTL_MS),
        },
      });
    });
  } catch (error) {
    logger.error("[POST /api/workspaces/connect-link] Unexpected error", { error, workspaceId, userId: context.user.id });
    return NextResponse.json({ error: "Couldn't make the link. Try again." }, { status: 500 });
  }
  if (link instanceof NextResponse) return link;
  if (!link) return NextResponse.json({ error: CONNECT_LINK_NEWER_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });

  return NextResponse.json({ link: toLinkDto(link, workspaceId) });
}

/** R78-E: Turn off pressed on a link a co-owner has since replaced. */
export const CONNECT_LINK_REPLACED_MESSAGE =
  "This link was already replaced by a newer one, which still works. Check the link shown now, then turn it off if you meant to.";

/**
 * Turn the link off. Idempotent: with nothing active it still answers ok.
 * R78-E: with `id` (the link the panel shows) only that link goes off, so a
 * panel left open never turns off the one a co-owner just sent a client; if a
 * newer link is live instead, 409 LINK_REPLACED. Without it: any live link.
 */
export async function DELETE(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const body = (await readJsonObject(request)) ?? {};
  const workspaceId = contextOrError.workspace.id;
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (mismatch) return mismatch;
  if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
    return NextResponse.json({ error: "Reload this page, then turn the link off again." }, { status: 400 });
  }

  const now = new Date();
  const revoked = await ownerTransaction(contextOrError, (tx) =>
    tx.workspaceConnectLink.updateMany({
      where: { ...(typeof body.id === "string" ? { id: body.id } : {}), workspaceId, revokedAt: null },
      data: { revokedAt: now },
    }),
  );
  if (revoked instanceof NextResponse) return revoked;
  if (typeof body.id === "string" && revoked.count === 0) {
    const live = await prisma.workspaceConnectLink.findFirst({
      where: { workspaceId, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true },
    });
    if (live) return NextResponse.json({ error: CONNECT_LINK_REPLACED_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
