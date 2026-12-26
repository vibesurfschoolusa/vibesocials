import { NextResponse } from "next/server";

import { heldPostCount, holdMembersScheduledPosts, notifyOwnersOfHeldPosts, type HeldPost } from "@/lib/approval";
import { ownerAuthorityGone, sessionGone, type AuthorityGone } from "@/lib/currentAuthority";
import { prisma } from "@/lib/db";
import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { requireOwnerContext } from "@/lib/workspace";
import { THEIR_ROLE_CHANGED_MESSAGE, YOUR_ROLE_CHANGED_MESSAGE, demoteAnswer, type DemoteAnswer } from "@/lib/memberRoleAnswer";
import { renderedWorkspaceRefusal } from "@/lib/workspaceChanged";
import { emailVerificationAvailable } from "@/lib/workspaceStatus";
import { lockWorkspaceOwners } from "@/server/account/deleteWorkspace";
import { payerRefusal } from "@/server/billing/payerRefusal";
import { resolvePlatformCaptions } from "@/server/jobs/posting";
import { notifyOwnersOfApprovalRequest } from "@/server/notifications/approvalRequested";
import { noticeOwnersOfLeaverConnections } from "@/server/notifications/leaverConnectionsEmail";

import { noticeDemotedOwner, noticeOwnersOfFormerOwner } from "../formerOwnerNotice";
import { ownerStaysLock, type OwnerUndoLock } from "../../ownerUndoWindow";

/**
 * R25 new-customer L2: the target is no longer in the workspace (removed by
 * another owner, left, or changed meanwhile). `gone` lets the Team card drop
 * the row; the 404 still says nothing about other workspaces.
 */
function memberGone() {
  return NextResponse.json(
    {
      error: "This person is no longer in the workspace. Reload the page to see the current members.",
      gone: true,
    },
    { status: 404 },
  );
}

/**
 * KK3 follow-up: a promote or demote matched nothing, but the person is still
 * in the workspace: another owner changed their role meanwhile. Not "gone", so
 * the Team card keeps the row.
 */
function roleChanged(error: string = THEIR_ROLE_CHANGED_MESSAGE) {
  return NextResponse.json({ error, roleChanged: true }, { status: 409 });
}

/** The caller was signed out, or is no longer an owner, while the request was open. */
function callerGone(gone: AuthorityGone) {
  return gone === "signed_out" ? signedOutResponse() : roleChanged(YOUR_ROLE_CHANGED_MESSAGE);
}

async function stillMember(
  db: Pick<typeof prisma, "workspaceMember">,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const membership = await db.workspaceMember.findFirst({ where: { workspaceId, userId }, select: { role: true } });
  return membership !== null;
}

type DemoteRefusal = Exclude<DemoteAnswer, { kind: "demote" }>;
type DemoteOutcome =
  | { callerGone: AuthorityGone }
  | { undoLock: OwnerUndoLock }
  | { refused: DemoteRefusal } | { joinLinksRevoked: number; held: HeldPost[] };

interface MemberRouteContext {
  params: Promise<{ userId: string }>;
}

/**
 * DELETE /api/workspaces/members/[userId]
 *
 * Owner-only member removal (design doc §4). v1 has no ownership-transfer
 * flow (out of scope — design doc §10), so the owner can never remove
 * themselves; they'd be left with an ownerless workspace. This is checked
 * BEFORE the not-a-member lookup since the owner is always a member of their
 * own active workspace, so a self-removal attempt would otherwise reach the
 * (misleading) 404 branch instead of the correct 400.
 *
 * Owner-role targets remain non-removable through THIS route (review fix
 * round 1, Minor 2); one answers the 409 roleChanged (R26). Multi-owner now exists (Task D1), so removing a co-owner
 * is the explicit demotion flow this guard always anticipated —
 * `PATCH /api/workspaces/members/[userId] { role: "member" }`, not a member
 * delete. The role is still read for the 400-vs-404 disambiguation, and the
 * guard is REPEATED in the delete's where clause (`role: { not: "owner" }`,
 * conditional-mutation pattern) so a promotion racing between the read and the
 * delete still can't remove an owner — the delete then matches nothing and
 * answers 409 roleChanged (404 gone if they left). To remove a co-owner: demote them via PATCH first, then DELETE.
 *
 * Removal also REVOKES the workspace's active invite links (2026-11-01 audit):
 * the join link is 7-day / unlimited-use, so a removed member holding it could
 * otherwise rejoin immediately. The delete and the revoke run in one
 * transaction (a refused or no-op removal revokes nothing); the response is
 * `{ ok: true, invitesRevoked }` so the owner's UI can clear the link it is
 * showing. "Active" means `revokedAt: null`, exactly as the invites route
 * defines it.
 *
 * Red team follow-up 2026-12-24: each write here first takes the ws-owners
 * lock and reads the caller's session and role again (lib/currentAuthority.ts),
 * so a request held open past the caller's own demotion, removal or password
 * reset changes nobody: 409 roleChanged about their role, or the signed-out 401.
 *
 * DELETE and PATCH carry `{ workspaceId }`, the workspace the Team card was
 * rendered for (F3): the active workspace is one cookie every tab shares and a
 * person can be in both workspaces, so a stale tab must not remove or change
 * them in the other one.
 */
export async function DELETE(request: Request, { params }: MemberRouteContext) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;
  const refusal = renderedWorkspaceRefusal((await readJsonObject(request))?.workspaceId, context);
  if (refusal) {
    return refusal;
  }

  const { userId: targetUserId } = await params;

  if (targetUserId === context.user.id) {
    return NextResponse.json(
      { error: "Transfer ownership before removing yourself." },
      { status: 400 },
    );
  }

  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: context.workspace.id, userId: targetUserId },
    select: { role: true },
  });

  if (!membership) {
    return memberGone();
  }

  // R26 new-customer L2: the Team card offers Remove only on a member row, so
  // an owner here was made owner by a co-owner meanwhile. The role change's
  // answer lets the card close the dialog and keep the row.
  if (membership.role === "owner") {
    return roleChanged();
  }

  // R6-security L1: a co-owner could demote the payer and then remove them,
  // and their card would keep paying for a workspace they are no longer in.
  const payer = await payerRefusal({ userId: targetUserId, workspaceIds: [context.workspace.id], removedByOther: true });
  if (payer) {
    return NextResponse.json({ error: payer.error }, { status: payer.status });
  }

  const outcome = await prisma.$transaction(async (tx) => {
    await lockWorkspaceOwners(tx, context.workspace.id);
    const gone = await ownerAuthorityGone(tx, context.user, context.workspace.id);
    if (gone) return { callerGone: gone };

    const { count } = await tx.workspaceMember.deleteMany({
      where: { workspaceId: context.workspace.id, userId: targetUserId, role: { not: "owner" } },
    });
    if (count === 0) {
      return null;
    }

    const revoked = await tx.workspaceInvite.updateMany({
      where: { workspaceId: context.workspace.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { invitesRevoked: revoked.count };
  });

  // The delete matched nothing: gone, or (the role change's rule) made owner
  // meanwhile and still here.
  if (!outcome) {
    return (await stillMember(prisma, context.workspace.id, targetUserId)) ? roleChanged() : memberGone();
  }
  if (outcome.callerGone) {
    return callerGone(outcome.callerGone);
  }

  // R118-P item 5: a member who was an owner may have connected accounts with
  // their own sign-in; the owners are told. After the commit; never throws.
  await noticeOwnersOfLeaverConnections({
    workspaceId: context.workspace.id,
    workspaceName: context.workspace.name,
    leaverId: targetUserId,
    how: "removed",
    at: new Date(),
  });
  return NextResponse.json({ ok: true, invitesRevoked: outcome.invitesRevoked }, { status: 200 });
}

/**
 * PATCH /api/workspaces/members/[userId]  { role: "owner" | "member" }
 *
 * Owner-only co-owner management (Task D1, multi-owner). Promotes a member to
 * owner or demotes an owner to member; returns 200 `{ ok: true, role }`.
 * Idempotent — a no-op role change writes nothing. A non-member target 404s
 * (no existence oracle), an unknown role 400s.
 *
 * INVARIANT — a workspace always has >= 1 owner:
 *   - PROMOTE only ADDS an owner, so it can never zero the owner set: a
 *     role-guarded `updateMany`. It still takes DEMOTE's lock, so the caller
 *     can't be demoted between the read of their role and the write.
 *   - DEMOTE (including SELF-demotion) can REMOVE the last owner, so it runs
 *     inside a `$transaction` that FIRST takes a Postgres transaction-scoped
 *     advisory lock keyed `ws-owners:<workspaceId>` — the SAME key
 *     `POST /api/workspaces/leave`'s owner path takes, so a concurrent
 *     demote and owner-leave on one workspace serialize and cannot race it to
 *     zero owners — then RE-READS both people's roles and the owner
 *     count INSIDE the lock, and demoteAnswer (lib/memberRoleAnswer.ts)
 *     decides: the last owner's own Make member is refused with 400, a role
 *     changed meanwhile is 409, a target gone 404; otherwise it demotes via a
 *     conditional `updateMany`. `pg_advisory_xact_lock`
 *     auto-releases at commit/rollback (the `ensurePersonalWorkspace`
 *     precedent, src/lib/workspace.ts).
 *
 * Self-demotion needs no special case: it flows through that same last-owner
 * guard, so an owner may step down to member iff another owner remains.
 *
 * Red team follow-up 2026-12-24: an owner whose email change can still be
 * undone can't step down yet (../../ownerUndoWindow.ts): 409. Another owner
 * can demote them, so a hijacker does not keep owner access.
 *
 * R111-A: while the workspace requires approval, the person's scheduled posts
 * nobody approved are held in the same transaction, as a new member post is
 * (lib/approval.ts holdMembersScheduledPosts); the owners are told after the
 * commit and the answer carries `postsHeld` when any were.
 */
export async function PATCH(request: Request, { params }: MemberRouteContext) {
  const contextOrError = await requireOwnerContext();
  if (contextOrError instanceof NextResponse) {
    return contextOrError;
  }
  const context = contextOrError;

  // Per-user throttle on this mutation endpoint (same shared 429 envelope as
  // the posts mutations). After the owner gate — the throttle is on the
  // endpoint, not the outcome — but before ANY membership read/write.
  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "workspaces/members",
    limit: 60,
    windowMs: 5 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const body = await readJsonObject(request);
  if (!body) {
    return invalidJsonBodyResponse();
  }
  const refusal = renderedWorkspaceRefusal(body.workspaceId, context);
  if (refusal) {
    return refusal;
  }
  const role = body.role;
  if (role !== "owner" && role !== "member") {
    return NextResponse.json({ error: "Invalid role." }, { status: 400 });
  }

  const { userId: targetUserId } = await params;
  const workspaceId = context.workspace.id;

  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId, userId: targetUserId },
    select: { role: true, user: { select: { emailVerifiedAt: true, googleLinkedAt: true } } },
  });
  if (!membership) {
    return memberGone();
  }

  // Idempotent: already the requested role — write nothing.
  if (membership.role === role) {
    return NextResponse.json({ ok: true, role }, { status: 200 });
  }

  // Promote member -> owner. Adding an owner can never drop the workspace to
  // zero owners, so the ws-owners lock is only for the caller's own role (see
  // DELETE's doc comment). The `role: "member"` guard keeps the update
  // conditional (a concurrent change between the read and the write matches
  // nothing -> 404).
  if (role === "owner") {
    // Red team 2026-12-24: an unconfirmed account may be on an address that
    // isn't its holder's, and ownership would outlive the real person's
    // password reset, leaving them a co-owner they never chose.
    if (emailVerificationAvailable() && !membership.user.emailVerifiedAt && !membership.user.googleLinkedAt) {
      return NextResponse.json(
        {
          error:
            "This person hasn't confirmed their email address yet. Once they confirm it, you can make them an owner.",
          code: "EMAIL_UNCONFIRMED",
        },
        { status: 403 },
      );
    }
    const outcome = await prisma.$transaction(async (tx) => {
      await lockWorkspaceOwners(tx, workspaceId);
      const gone = await ownerAuthorityGone(tx, context.user, workspaceId);
      if (gone) return { callerGone: gone };
      return tx.workspaceMember.updateMany({
        where: { workspaceId, userId: targetUserId, role: "member" },
        data: { role: "owner" },
      });
    });
    if ("callerGone" in outcome) {
      return callerGone(outcome.callerGone);
    }
    if (outcome.count === 0) {
      return (await stillMember(prisma, workspaceId, targetUserId)) ? roleChanged() : memberGone();
    }
    return NextResponse.json({ ok: true, role }, { status: 200 });
  }

  // Demote owner -> member. This CAN remove the last owner, so serialize on the
  // shared ws-owners advisory lock and re-read the roles INSIDE it.
  const outcome = await prisma.$transaction(async (tx): Promise<DemoteOutcome> => {
    await lockWorkspaceOwners(tx, workspaceId);
    // The caller's role is demoteAnswer's to judge, below.
    const gone = await sessionGone(tx, context.user);
    if (gone) return { callerGone: gone };

    // R37 security L1: the read before the lock may be stale (a co-owner
    // stepped down, left, or demoted the caller meanwhile), so both roles are
    // read again here and one rule decides.
    const self = targetUserId === context.user.id;
    const caller = await tx.workspaceMember.findFirst({
      where: { workspaceId, userId: context.user.id },
      select: { role: true },
    });
    const target = self
      ? caller
      : await tx.workspaceMember.findFirst({ where: { workspaceId, userId: targetUserId }, select: { role: true } });
    const ownerCount = await tx.workspaceMember.count({ where: { workspaceId, role: "owner" } });
    const otherMembers = await tx.workspaceMember.count({ where: { workspaceId, userId: { not: targetUserId } } });
    const answer = demoteAnswer({
      self,
      callerRole: caller?.role ?? null,
      targetRole: target?.role ?? null,
      ownerCount,
      otherMembers,
    });
    if (answer.kind !== "demote") {
      return { refused: answer };
    }
    const undoLock = self ? await ownerStaysLock(tx, { ownerId: targetUserId, action: "step_down", now: new Date() }) : null;
    if (undoLock) return { undoLock };

    const { count } = await tx.workspaceMember.updateMany({
      where: { workspaceId, userId: targetUserId, role: "owner" },
      data: { role: "member" },
    });
    if (count === 0) {
      const refused: DemoteRefusal = (await stillMember(tx, workspaceId, targetUserId))
        ? { kind: "their_role_changed", error: THEIR_ROLE_CHANGED_MESSAGE }
        : { kind: "gone" };
      return { refused };
    }
    // R8-client-journey L1 / security L2: as on leave, the invite links they
    // made as an owner stop working with their ownership (same transaction),
    // so a copy they kept can't add anyone.
    const revoked = await tx.workspaceInvite.updateMany({
      where: { workspaceId, createdById: targetUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const approval = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { requireApproval: true } });
    const held = approval?.requireApproval
      ? await holdMembersScheduledPosts(tx, { workspaceId, userIds: [targetUserId], now: new Date() })
      : [];
    return { joinLinksRevoked: revoked.count, held };
  });
  if ("callerGone" in outcome) {
    return callerGone(outcome.callerGone);
  }
  if ("undoLock" in outcome) {
    return NextResponse.json(outcome.undoLock, { status: 409 });
  }
  if ("refused" in outcome) {
    const { refused } = outcome;
    if (refused.kind === "gone") return memberGone();
    if (refused.kind === "last_owner") return NextResponse.json({ error: refused.error }, { status: 400 });
    return roleChanged(refused.error);
  }

  // R5-security L1: as an owner they could copy the client links, which keep
  // working, so the other owners are emailed. After the commit; never throws.
  // The Team card reads which links still work itself (GET client-links).
  await noticeOwnersOfFormerOwner({
    workspaceId,
    workspaceName: context.workspace.name,
    formerOwnerId: targetUserId,
    at: new Date(),
    joinLinksRevoked: outcome.joinLinksRevoked,
    demoted: true,
  });
  // Red team follow-up 2026-12-24: the person themselves is told too, unless
  // they stepped down on their own. Never throws.
  if (targetUserId !== context.user.id) {
    await noticeDemotedOwner({
      workspaceId,
      workspaceName: context.workspace.name,
      demotedUserId: targetUserId,
      demotedBy: context.user,
      at: new Date(),
    });
  }
  // R118-P item 5: and about the connections they made with their own sign-in.
  await noticeOwnersOfLeaverConnections({
    workspaceId,
    workspaceName: context.workspace.name,
    leaverId: targetUserId,
    how: "demoted",
    at: new Date(),
  });
  // After the commit, as for a new submission. Never throws.
  if (outcome.held.length > 0) {
    await notifyOwnersOfHeldPosts(
      { notify: notifyOwnersOfApprovalRequest, resolvePlatformCaptions },
      { workspaceId, workspaceName: context.workspace.name, held: outcome.held },
    );
  }
  const postsHeld = heldPostCount(outcome.held);
  // R9-client-journey L1: the Team card drops the invite link it shows when it was turned off.
  return NextResponse.json(
    { ok: true, role, joinLinksRevoked: outcome.joinLinksRevoked, ...(postsHeld > 0 ? { postsHeld } : {}) },
    { status: 200 },
  );
}
