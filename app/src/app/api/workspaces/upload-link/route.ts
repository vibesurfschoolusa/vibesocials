import { NextResponse } from "next/server";

import { ownerTransaction } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { generateInviteToken } from "@/lib/inviteToken";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { openSecret, sealSecret } from "@/lib/tokenCrypto";
import {
  UPLOAD_LINK_CREATE_LIMIT_REASON,
  UPLOAD_LINK_CREATES_PER_HOUR,
  UPLOAD_LINK_NO_FILES_NOTICE,
  UPLOAD_LINK_NO_FILES_RESEND,
  uploadLinkUrl,
} from "@/lib/uploadLink";
import { planFeatureResponse } from "@/lib/planFeatureResponse";
import { clientLinkCreateRefusal, clientLinkPanelStatus } from "@/server/clientLinkPanelStatus";
import { requireOwnerContext } from "@/lib/workspace";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { linkTakesFiles, unconfirmedRuleFor } from "@/app/api/upload/uploadBudget";
import { renderedWorkspaceRefusal, type ActiveWorkspace } from "@/lib/workspaceChanged";

/**
 * The workspace's client upload link (2026-11-10), for its owners only. The raw
 * token is kept sealed so an owner can copy the address again; a member gets
 * the owner gate's 403 and never sees it.
 *
 * The active workspace is a cookie every tab shares, so the Media page sends
 * the workspace it was rendered for (GET: `?workspaceId=`, POST and DELETE: a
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

type LinkRow = {
  id: string;
  tokenSealed: string;
  uploadCount: number;
  lastUsedAt: Date | null;
  createdAt: Date;
};

function toLinkDto(row: LinkRow, workspaceId: string) {
  let url: string | null = null;
  try {
    url = uploadLinkUrl(process.env.NEXTAUTH_URL, openSecret(row.tokenSealed));
  } catch (error) {
    // A changed encryption key: the counts still show, and Replace makes a new link.
    logger.error("[upload-link] Couldn't open the sealed link token", { error, workspaceId });
  }
  return {
    // R79-O: Replace and Turn off send it back, so only the link the panel shows is acted on.
    id: row.id,
    url,
    uploadCount: row.uploadCount,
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

  const link = await prisma.workspaceUploadLink.findFirst({
    where: { workspaceId, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });
  // R86-A fix round 1: say when the link takes no files (linkTakesFiles), so
  // it is not handed out for nothing; nothing extra when that can't be read.
  const noFilesNotice =
    link && (await linkTakesFiles(workspaceId)) === false
      ? contextOrError.user.emailVerifiedAt
        ? UPLOAD_LINK_NO_FILES_NOTICE
        : `${UPLOAD_LINK_NO_FILES_NOTICE} ${UPLOAD_LINK_NO_FILES_RESEND}`
      : null;
  return NextResponse.json({
    link: link ? toLinkDto(link, workspaceId) : null,
    ...(noFilesNotice ? { noFilesNotice } : {}),
    ...clientLinkPanelStatus(contextOrError.workspace),
  });
}

/** R86-A: an owner whose email is not confirmed, in a workspace the unconfirmed limits apply to. */
const UPLOAD_LINK_CONFIRM_EMAIL_MESSAGE =
  "Confirm your email address to make a client upload link. If the confirmation email is gone, use Resend email in the banner at the top of the page.";

/** R79-O: Create or Replace pressed on a panel that does not show the live link. */
export const UPLOAD_LINK_NEWER_MESSAGE =
  "A newer upload link was made since this page loaded, and it still works. Check the link shown now, then replace it if you meant to.";

/**
 * Create the link, or replace it: the old one is revoked in the same
 * transaction, under a per-workspace advisory lock, so two at once still leave
 * exactly one active link (as POST /api/workspaces/invites does).
 * R79-O: `replacesId` is the link the panel shows (null: none). If another
 * link is live, 409 LINK_REPLACED and nothing is revoked, so a stale panel
 * never turns off a co-owner's newer link. Without it: as before.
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
  // R86-A: a link made by an unconfirmed owner could park ~20 GB a day (and a
  // replaced one a fresh day), so making or replacing one waits for the email
  // where the unconfirmed limits apply (uploadBudget.ts unconfirmedRuleFor).
  if (!context.user.emailVerifiedAt) {
    let counted: boolean;
    try {
      counted = (await unconfirmedRuleFor(workspaceId)).counted;
    } catch (error) {
      logger.error("[upload-link] Couldn't read the workspace for the unconfirmed rule", { error, workspaceId });
      return limitUncheckedResponse();
    }
    if (counted) {
      return NextResponse.json({ error: UPLOAD_LINK_CONFIRM_EMAIL_MESSAGE, code: "EMAIL_UNCONFIRMED" }, { status: 403 });
    }
  }
  const pinned = "replacesId" in body;
  if (pinned && body.replacesId !== null && (typeof body.replacesId !== "string" || body.replacesId === "")) {
    return NextResponse.json({ error: "Reload this page, then make the link again." }, { status: 400 });
  }

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/upload-link",
    limit: UPLOAD_LINK_CREATES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit, UPLOAD_LINK_CREATE_LIMIT_REASON);
  }

  const { raw, hash } = generateInviteToken();

  let link;
  try {
    link = await ownerTransaction(context, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-upload-link:${workspaceId}`}))`;
      if (pinned) {
        // The link GET shows: the newest one not revoked.
        const live = await tx.workspaceUploadLink.findFirst({
          where: { workspaceId, revokedAt: null },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        if (live && live.id !== body.replacesId) return null;
      }
      await tx.workspaceUploadLink.updateMany({
        where: { workspaceId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return tx.workspaceUploadLink.create({
        data: {
          workspaceId,
          tokenHash: hash,
          tokenSealed: sealSecret(raw),
          createdById: context.user.id,
        },
      });
    });
  } catch (error) {
    logger.error("[POST /api/workspaces/upload-link] Unexpected error", {
      error,
      workspaceId,
      userId: context.user.id,
    });
    return NextResponse.json({ error: "Couldn't make the link. Try again." }, { status: 500 });
  }
  if (link instanceof NextResponse) return link;
  if (!link) return NextResponse.json({ error: UPLOAD_LINK_NEWER_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });

  return NextResponse.json({ link: toLinkDto(link, workspaceId) });
}

/** R79-O: Turn off pressed on a link a co-owner has since replaced. */
export const UPLOAD_LINK_REPLACED_MESSAGE =
  "This upload link was already replaced by a newer one, which still works. Check the link shown now, then turn it off if you meant to.";

/**
 * Turn the link off. Idempotent: with nothing active it still answers ok.
 * R79-O: with `id` (the link the panel shows) only that link goes off; if a
 * newer link is live instead, 409 LINK_REPLACED. Without it: any live link.
 */
export async function DELETE(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) return contextOrError;
  const workspaceId = contextOrError.workspace.id;
  const body = (await readJsonObject(request)) ?? {};
  const mismatch = renderedWorkspaceRefusal(body.workspaceId, contextOrError);
  if (mismatch) return mismatch;
  if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
    return NextResponse.json({ error: "Reload this page, then turn the link off again." }, { status: 400 });
  }

  const revoked = await ownerTransaction(contextOrError, (tx) =>
    tx.workspaceUploadLink.updateMany({
      where: { ...(typeof body.id === "string" ? { id: body.id } : {}), workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
  if (revoked instanceof NextResponse) return revoked;
  if (typeof body.id === "string" && revoked.count === 0) {
    const live = await prisma.workspaceUploadLink.findFirst({ where: { workspaceId, revokedAt: null }, select: { id: true } });
    if (live) return NextResponse.json({ error: UPLOAD_LINK_REPLACED_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
