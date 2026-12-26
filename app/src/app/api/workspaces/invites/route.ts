import { NextResponse } from "next/server";

import { inviteLinkWorks } from "@/app/api/invites/[token]/inviteMaker";
import { ownerTransaction } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { readJsonObject } from "@/lib/http";
import { generateInviteToken, INVITE_TTL_MS } from "@/lib/inviteToken";
import { logger } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { requireOwnerContext } from "@/lib/workspace";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { appLinkBase } from "@/lib/siteOrigin";
import { unconfirmedOwnerRefusal } from "@/lib/confirmedOwner";

/**
 * GET /api/workspaces/invites
 *
 * Returns the active (non-revoked) invite's metadata, if any. `url` is
 * ALWAYS null here: only the SHA-256 hash of the raw token is ever
 * persisted (see src/lib/inviteToken.ts), so once the create-time response
 * has been shown, the link is unrecoverable — `url: null` signals "an
 * active invite exists but its link can't be re-shown." Task 7's UI offers
 * Revoke + Create-new instead of a re-show affordance.
 *
 * R10-client-journey L3: only a link that still works (inviteLinkWorks: not
 * expired, its maker still an owner); otherwise null, so the card offers Create.
 */
export async function GET(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }

  // R32: the page's workspace, so Team never shows another one's invite link.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), contextOrError);
  if (workspaceRefusal) return workspaceRefusal;
  const context = contextOrError;

  const invite = await prisma.workspaceInvite.findFirst({
    where: { workspaceId: context.workspace.id, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });

  if (!invite || (await inviteLinkWorks(prisma, invite)) !== true) {
    return NextResponse.json({ invite: null }, { status: 200 });
  }

  return NextResponse.json(
    {
      invite: {
        // R78-E: Revoke sends it back, so only the link the card shows is revoked.
        id: invite.id,
        url: null,
        expiresAt: invite.expiresAt.toISOString(),
        createdAt: invite.createdAt.toISOString(),
      },
    },
    { status: 200 },
  );
}

/** R79-O: Create pressed on a Team card that does not show the live link. */
export const INVITE_NEWER_MESSAGE =
  "A newer invite link was made since this page loaded, and it still works. Check the link shown now, then make a new one if you meant to.";

/** New invite links one owner makes in an hour, counted across every workspace they own. */
const INVITES_PER_HOUR = 10;
/** The reason before the wait (tooManyTriesResponse), as client-links words its own. */
export const INVITES_LIMIT_REASON = `You've made new invite links ${INVITES_PER_HOUR} times this hour, counted across all your workspaces.`;

/**
 * POST /api/workspaces/invites
 *
 * Single-active-invite policy (design doc §1/§4): revokes every currently
 * active invite for this workspace, then creates a new one — both inside one
 * transaction, so a reader never observes a workspace with zero AND the old
 * invite simultaneously "active", nor two active invites at once.
 *
 * CONCURRENCY (review fix round 1, Important 2): revoke-then-create alone
 * is not atomic ACROSS transactions — two concurrent POSTs could each
 * revoke the (same) prior invites and then BOTH create, leaving two active
 * invites. The transaction therefore first takes a Postgres
 * TRANSACTION-SCOPED advisory lock keyed per workspace
 * (`pg_advisory_xact_lock` — auto-released at commit/rollback), the same
 * pattern `ensurePersonalWorkspace` in src/lib/workspace.ts established:
 * the second POST blocks on the lock until the first commits, then its
 * revoke pass sees (and revokes) the first's fresh invite before creating
 * its own — at most one active invite survives any interleaving.
 *
 * Returns the raw token embedded in the join URL; this is the ONLY time the
 * raw token is ever available (only its hash is persisted).
 *
 * POST and DELETE carry `{ workspaceId }`, the workspace the Team card was
 * rendered for (F3): the active workspace is one cookie for every tab, so a
 * stale tab must not invite people into, or revoke the link of, another one.
 *
 * R71 client-journey L2: each create takes a lock and writes a row, so it has
 * the same per-person hourly limit as every other link create; the limit also
 * bounds how many revoked rows pile up.
 *
 * R79-O: `replacesId` is the link the Team card shows (null: none). If the
 * live link, as GET would show it, is another one, 409 LINK_REPLACED and
 * nothing is revoked, so a stale card never turns off a co-owner's newer
 * link. Without it (a page open across the release): as before.
 */
export async function POST(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;
  const body = (await readJsonObject(request)) ?? {};
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }
  const unconfirmed = await unconfirmedOwnerRefusal(context.user, context.workspace.id, "invite");
  if (unconfirmed) {
    return unconfirmed;
  }
  const pinned = "replacesId" in body;
  if (pinned && body.replacesId !== null && (typeof body.replacesId !== "string" || body.replacesId === "")) {
    return NextResponse.json({ error: "Reload this page, then make the invite link again." }, { status: 400 });
  }

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/invites",
    limit: INVITES_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit, INVITES_LIMIT_REASON);
  }

  const { raw, hash } = generateInviteToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

  let invite;
  try {
    invite = await ownerTransaction(context, async (tx) => {
      // Serialize invite creation per workspace (see doc comment above).
      // hashtext() folds the string key into the advisory-lock integer
      // space; xact-scoped, so it releases when this transaction ends.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ws-invite:${context.workspace.id}`}))`;

      if (pinned) {
        const live = await tx.workspaceInvite.findFirst({
          where: { workspaceId: context.workspace.id, revokedAt: null },
          orderBy: { createdAt: "desc" },
        });
        // GET shows only a link that works, so one that does not counts as none shown.
        if (live && live.id !== body.replacesId && (await inviteLinkWorks(tx, live)) === true) return null;
      }

      await tx.workspaceInvite.updateMany({
        where: { workspaceId: context.workspace.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      return tx.workspaceInvite.create({
        data: {
          workspaceId: context.workspace.id,
          tokenHash: hash,
          createdById: context.user.id,
          expiresAt,
        },
      });
    });
  } catch (error) {
    logger.error("[POST /api/workspaces/invites] Unexpected error", {
      error,
      workspaceId: context.workspace.id,
      userId: context.user.id,
    });
    return NextResponse.json({ error: "Couldn't create an invite link. Try again in a minute." }, { status: 500 });
  }
  if (invite instanceof NextResponse) return invite;
  if (!invite) {
    return NextResponse.json({ error: INVITE_NEWER_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });
  }

  const url = `${appLinkBase(process.env.NEXTAUTH_URL)}/join/${raw}`;

  return NextResponse.json(
    { url, expiresAt: invite.expiresAt.toISOString(), id: invite.id },
    { status: 200 },
  );
}

/** R78-E: Revoke pressed on an invite link a co-owner has since replaced. */
export const INVITE_REPLACED_MESSAGE =
  "This invite link was already replaced by a newer one, which still works. Check the link shown now, then revoke it if you meant to.";

/**
 * DELETE /api/workspaces/invites
 *
 * Revokes the workspace's active invite, if any. Idempotent: revoking when
 * there is nothing active still returns 200 { ok: true } (the resulting
 * state — no active invite — is identical either way).
 *
 * R78-E: with `id` (the link the Team card shows) only that link is revoked,
 * so a card left open never revokes one a co-owner just made; if a newer link
 * is live instead, 409 LINK_REPLACED. Without it: any live link, as before.
 */

export async function DELETE(request: Request) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;
  const body = (await readJsonObject(request)) ?? {};
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }
  if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
    return NextResponse.json({ error: "Reload this page, then revoke the invite link again." }, { status: 400 });
  }

  const revoked = await ownerTransaction(context, (tx) =>
    tx.workspaceInvite.updateMany({
      where: { ...(typeof body.id === "string" ? { id: body.id } : {}), workspaceId: context.workspace.id, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
  if (revoked instanceof NextResponse) return revoked;
  if (typeof body.id === "string" && revoked.count === 0) {
    const live = await prisma.workspaceInvite.findFirst({
      where: { workspaceId: context.workspace.id, revokedAt: null },
      orderBy: { createdAt: "desc" },
    });
    if (live && (await inviteLinkWorks(prisma, live)) === true) {
      return NextResponse.json({ error: INVITE_REPLACED_MESSAGE, code: "LINK_REPLACED" }, { status: 409 });
    }
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
