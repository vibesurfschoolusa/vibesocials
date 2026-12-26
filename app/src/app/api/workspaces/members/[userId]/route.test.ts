import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// workspaces/active/route.test.ts). route.ts imports `@/lib/db`,
// `@/lib/workspace` (the shared `requireOwnerContext` owner gate — review
// fix round 1, Minor 1; its 401/403 mapping is unit-tested in
// src/lib/workspace.test.ts), and `@/lib/rateLimit` (PATCH's per-user
// throttle) at module scope, so all three must be mocked before route.ts is
// imported below.
const {
  findFirstMock,
  deleteManyMock,
  updateManyMock,
  countMock,
  inviteUpdateManyMock,
  transactionSpy,
  executeRawMock,
  requireOwnerContextMock,
  checkRateLimitMock,
  noticeMock,
  payerRefusalMock,
  demotedNoticeMock,
  caller,
} = vi.hoisted(() => ({
  demotedNoticeMock: vi.fn(),
  // The caller as read again inside the transaction (lib/currentAuthority.ts).
  caller: { sessionVersion: 0, role: "owner" as string | null },
  noticeMock: vi.fn(),
  payerRefusalMock: vi.fn(),
  findFirstMock: vi.fn(),
  deleteManyMock: vi.fn(),
  updateManyMock: vi.fn(),
  countMock: vi.fn(),
  inviteUpdateManyMock: vi.fn(),
  transactionSpy: vi.fn(),
  executeRawMock: vi.fn(),
  requireOwnerContextMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  // $transaction replays the callback against this same object, so
  // `tx.<model>.<op>` inside the demote transaction resolves to these same
  // mocks (mirrors posting.test.ts / workspace.test.ts). `$executeRaw`
  // receives the `ws-owners:<workspaceId>` advisory lock the demote path takes.
  const prisma: Record<string, unknown> = {
    $executeRaw: executeRawMock,
    $queryRaw: async () => [{ ...caller }],
    workspaceMember: {
      findFirst: findFirstMock,
      deleteMany: deleteManyMock,
      updateMany: updateManyMock,
      count: countMock,
    },
    // 2026-11-01 audit (Task 8): member removal revokes the workspace's active
    // invite links in the same transaction.
    workspaceInvite: { updateMany: inviteUpdateManyMock },
    // R111-A: a demotion reads whether the workspace requires approval (the
    // hold itself is tested in route.approvalHold.test.ts); off here.
    workspace: { findUnique: async () => ({ requireApproval: false }) },
    $transaction: (cb: (tx: unknown) => unknown) => {
      transactionSpy();
      return cb(prisma);
    },
  };
  return { prisma };
});

vi.mock("@/lib/workspace", () => ({
  requireOwnerContext: requireOwnerContextMock,
}));

vi.mock("@/lib/rateLimit", () => ({
  checkRateLimit: checkRateLimitMock,
}));
// R5-security L1: the email itself is tested in ../formerOwnerNotice.test.ts.
vi.mock("../formerOwnerNotice", () => ({ noticeOwnersOfFormerOwner: noticeMock, noticeDemotedOwner: demotedNoticeMock }));
// R118-P item 5: the email itself is tested in server/notifications/leaverConnectionsEmail.test.ts.
const { leaverNoticeMock } = vi.hoisted(() => ({ leaverNoticeMock: vi.fn() }));
vi.mock("@/server/notifications/leaverConnectionsEmail", () => ({ noticeOwnersOfLeaverConnections: leaverNoticeMock }));
// The window query itself is tested in server/auth/undoWindow.test.ts.
const { undoWindowMock } = vi.hoisted(() => ({ undoWindowMock: vi.fn<(db: unknown, userId: string) => Promise<Date | null>>(async () => null) }));
vi.mock("@/server/auth/undoWindow", () => ({ accountUndoWindowUntil: undoWindowMock }));
// R6-security L1: the payer rule is tested in server/billing/payerRefusal.test.ts.
vi.mock("@/server/billing/payerRefusal", () => ({ payerRefusal: payerRefusalMock }));

import { DELETE, PATCH } from "./route";
import { DEMOTE_ONLY_PERSON_MESSAGE, DEMOTE_SOLE_OWNER_MESSAGE } from "@/lib/leaveRefusals";
import { YOUR_ROLE_CHANGED_MESSAGE } from "@/lib/memberRoleAnswer";

// R25 new-customer L2: "Not found" told the owner nothing. Every answer for a
// person who is no longer in the workspace says so, and `gone` lets the Team
// card drop their row.
const MEMBER_GONE_ANSWER = {
  error: "This person is no longer in the workspace. Reload the page to see the current members.",
  gone: true,
};

const ROLE_CHANGED_ANSWER = {
  error: "Their role changed in the meantime. Reload the page to see the current members.",
  roleChanged: true,
};

const OWNER_CONTEXT = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner", sessionVersion: 0 },
  workspace: { id: "ws-1", name: "Acme", companyWebsite: null, defaultHashtags: null },
  role: "owner" as const,
  memberCount: 2,
};

function ctx(userId: string) {
  return { params: Promise.resolve({ userId }) };
}

/** The Team card sends the workspace its page was rendered for (F3). */
function patchReq(role: unknown, workspaceId: unknown = "ws-1") {
  return new Request("http://localhost", {
    method: "PATCH",
    body: JSON.stringify({ role, workspaceId }),
    headers: { "content-type": "application/json" },
  });
}

function deleteReq(body: unknown = { workspaceId: "ws-1" }) {
  return new Request("http://localhost", {
    method: "DELETE",
    ...(body === null ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

beforeEach(() => {
  Object.assign(caller, { sessionVersion: 0, role: "owner" });
  demotedNoticeMock.mockReset();
  findFirstMock.mockReset();
  deleteManyMock.mockReset();
  updateManyMock.mockReset();
  countMock.mockReset();
  inviteUpdateManyMock.mockReset();
  transactionSpy.mockReset();
  executeRawMock.mockReset();
  requireOwnerContextMock.mockReset();
  checkRateLimitMock.mockReset();

  requireOwnerContextMock.mockResolvedValue(OWNER_CONTEXT);
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  findFirstMock.mockResolvedValue({ role: "member" });
  deleteManyMock.mockResolvedValue({ count: 1 });
  updateManyMock.mockResolvedValue({ count: 1 });
  // Default: at least one OTHER owner exists, so demote/self-demote is allowed
  // unless a test narrows the count to 1 (target is the last owner).
  countMock.mockResolvedValue(2);
  executeRawMock.mockResolvedValue(1);
  inviteUpdateManyMock.mockResolvedValue({ count: 1 });
  noticeMock.mockReset();
  noticeMock.mockResolvedValue({ clientLinksToReplace: false });
  payerRefusalMock.mockReset();
  payerRefusalMock.mockResolvedValue(null);
});

describe("DELETE /api/workspaces/members/[userId]", () => {
  it("returns the gate's 401 response as-is when unauthenticated", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(401);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("returns the gate's 403 response as-is for a member (owner-gated)", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Your role or workspace changed. Reload the page." }, { status: 403 }),
    );

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Your role or workspace changed. Reload the page.",
    });
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("returns 400 and never deletes when the owner tries to remove themselves", async () => {
    const response = await DELETE(deleteReq(), ctx("user-1"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Transfer ownership before removing yourself.",
    });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  // R26 new-customer L2: the Team card shows Remove only on a member row, so an
  // owner here is someone a co-owner made owner meanwhile. The role change's
  // 409 roleChanged closes the dialog with "Reload" and keeps the row.
  it("never deletes an owner: 409 roleChanged, as a role change that lost a race answers", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(ROLE_CHANGED_ANSWER);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the target isn't a member of the active workspace", async () => {
    findFirstMock.mockResolvedValue(null);

    const response = await DELETE(deleteReq(), ctx("user-ghost"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(MEMBER_GONE_ANSWER);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-ghost" },
      select: { role: true },
    });
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("deletes via an atomic role-guarded delete scoped to the active workspace and target user, returns 200 { ok: true }", async () => {
    const response = await DELETE(deleteReq(), ctx("user-2"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true, invitesRevoked: 1 });
    // The role guard is repeated IN the delete's where clause so a
    // concurrent promotion between the read and the delete can't remove an
    // owner (conditional-mutation pattern, same as the posts cancel route).
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-2", role: { not: "owner" } },
    });
  });

  // R6-security L1: a co-owner could demote the payer and then remove them,
  // leaving their card paying for a workspace they are no longer in.
  it("refuses (409, no delete) removing the member who pays for the running plan", async () => {
    const sentence =
      "This member pays for Acme's plan. They cancel it with Manage your payment in Settings first (it stays active until the end of the period); you can then remove them, and another owner can start their own plan.";
    payerRefusalMock.mockResolvedValue({ status: 409, error: sentence });

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: sentence });
    expect(payerRefusalMock).toHaveBeenCalledWith({ userId: "user-2", workspaceIds: ["ws-1"], removedByOther: true });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the atomic delete matches nothing (membership raced away) and revokes NO invites", async () => {
    findFirstMock.mockResolvedValueOnce({ role: "member" }).mockResolvedValueOnce(null);
    deleteManyMock.mockResolvedValue({ count: 0 });

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(MEMBER_GONE_ANSWER);
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
  });

  // Lead follow-up: the same rule as the role change. Made owner between the
  // read and the delete, the person is still here: 409 roleChanged, row kept.
  it("the atomic delete matches nothing but the person is still in the workspace: 409 roleChanged", async () => {
    findFirstMock.mockResolvedValueOnce({ role: "member" }).mockResolvedValueOnce({ role: "owner" });
    deleteManyMock.mockResolvedValue({ count: 0 });

    const response = await DELETE(deleteReq(), ctx("user-2"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(ROLE_CHANGED_ANSWER);
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
  });

  describe("revokes the workspace's invite links (2026-11-01 audit, Task 8)", () => {
    it("revokes every active (unrevoked) invite of the active workspace and reports how many", async () => {
      inviteUpdateManyMock.mockResolvedValue({ count: 2 });

      const response = await DELETE(deleteReq(), ctx("user-2"));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, invitesRevoked: 2 });
      expect(inviteUpdateManyMock).toHaveBeenCalledTimes(1);
      expect(inviteUpdateManyMock).toHaveBeenCalledWith({
        where: { workspaceId: "ws-1", revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it("reports invitesRevoked: 0 when there was no active invite", async () => {
      inviteUpdateManyMock.mockResolvedValue({ count: 0 });

      const response = await DELETE(deleteReq(), ctx("user-2"));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, invitesRevoked: 0 });
    });

    it("removes the member and revokes the invites inside ONE transaction, member first", async () => {
      const order: string[] = [];
      deleteManyMock.mockImplementation(async () => {
        order.push("delete-member");
        return { count: 1 };
      });
      inviteUpdateManyMock.mockImplementation(async () => {
        order.push("revoke-invites");
        return { count: 1 };
      });

      await DELETE(deleteReq(), ctx("user-2"));

      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["delete-member", "revoke-invites"]);
    });

    it("does NOT revoke invites when the removal is refused (self / owner target / not a member)", async () => {
      await DELETE(deleteReq(), ctx("user-1")); // self
      findFirstMock.mockResolvedValueOnce({ role: "owner" });
      await DELETE(deleteReq(), ctx("user-9")); // owner target
      findFirstMock.mockResolvedValueOnce(null);
      await DELETE(deleteReq(), ctx("user-ghost")); // non-member

      expect(inviteUpdateManyMock).not.toHaveBeenCalled();
    });
  });
});

describe("PATCH /api/workspaces/members/[userId]", () => {
  it("returns the gate's 401 response as-is when unauthenticated (no rate-limit, no db work)", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("returns the gate's 403 response as-is for a member (owner-gated)", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Your role or workspace changed. Reload the page." }, { status: 403 }),
    );

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Your role or workspace changed. Reload the page.",
    });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("checks the per-user members rate limit with the shared envelope, after the owner gate", async () => {
    await PATCH(patchReq("member"), ctx("user-2"));

    expect(checkRateLimitMock).toHaveBeenCalledWith({
      userId: "user-1",
      route: "workspaces/members",
      limit: 60,
      windowMs: 5 * 60 * 1000,
    });
  });

  it("429s with Retry-After and does no db work when the members rate limit blocks", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("120");
    await expect(response.json()).resolves.toEqual({
      error: "Too many tries. Wait 2 minutes, then try again.",
      retryAfterSeconds: 120,
    });
    expect(findFirstMock).not.toHaveBeenCalled(); // limited BEFORE any membership read
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it.each([
    ["null", "null"],
    ["an array", '["owner"]'],
    ["a string", '"owner"'],
    ["syntactically invalid JSON", "{not json"],
  ])("returns 400 'Invalid JSON body' for a body of %s, without reading membership", async (_label, raw) => {
    const response = await PATCH(
      new Request("http://localhost", {
        method: "PATCH",
        body: raw,
        headers: { "content-type": "application/json" },
      }),
      ctx("user-2"),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a role outside the enum, without reading membership", async () => {
    const response = await PATCH(patchReq("superadmin"), ctx("user-2"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid role." });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("returns 404 (no existence oracle) when the target isn't a member of the active workspace", async () => {
    findFirstMock.mockResolvedValue(null);

    const response = await PATCH(patchReq("owner"), ctx("user-ghost"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(MEMBER_GONE_ANSWER);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-ghost" },
      select: { role: true, user: { select: { emailVerifiedAt: true, googleLinkedAt: true } } },
    });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it("is an idempotent no-op (200, NO write) when the target already has the requested role — owner", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, role: "owner" });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it("is an idempotent no-op (200, NO write) when the target already has the requested role — member", async () => {
    findFirstMock.mockResolvedValue({ role: "member" });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member" });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it("promotes a member to owner via a role-guarded updateMany, under the ws-owners lock (so the caller can't stop being an owner meanwhile)", async () => {
    findFirstMock.mockResolvedValue({ role: "member" });
    updateManyMock.mockResolvedValue({ count: 1 });

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, role: "owner" });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-2", role: "member" },
      data: { role: "owner" },
    });
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(executeRawMock.mock.calls.map(([, key]) => key)).toEqual(["ws-owners:ws-1"]);
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(updateManyMock.mock.invocationCallOrder[0]);
    expect(countMock).not.toHaveBeenCalled();
  });

  it("returns 404 when a promote's conditional updateMany matches nothing (member raced away)", async () => {
    findFirstMock.mockResolvedValueOnce({ role: "member" }).mockResolvedValueOnce(null);
    updateManyMock.mockResolvedValue({ count: 0 });

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(MEMBER_GONE_ANSWER);
  });

  it("demote: takes the ws-owners advisory lock FIRST, then re-reads the owner count INSIDE the transaction", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 1 });

    await PATCH(patchReq("member"), ctx("user-2"));

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    // $executeRaw is a tagged-template call: (TemplateStringsArray, ...values).
    const [strings, lockKey] = executeRawMock.mock.calls[0] as [readonly string[], string];
    expect(strings.join("?")).toContain("pg_advisory_xact_lock(hashtext(");
    expect(lockKey).toBe("ws-owners:ws-1");
    expect(countMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", role: "owner" } });
    // Lock STRICTLY precedes the owner-count read, which precedes the update.
    const lockOrder = executeRawMock.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(countMock.mock.invocationCallOrder[0]);
    expect(countMock.mock.invocationCallOrder[0]).toBeLessThan(
      updateManyMock.mock.invocationCallOrder[0],
    );
  });

  it("demotes an owner to member via a role-guarded updateMany when another owner exists (count >= 2)", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 1 });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(200);
    // The Team card reads the client links itself after a demotion (Check 4).
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member", joinLinksRevoked: 1 });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-2", role: "owner" },
      data: { role: "member" },
    });
  });

  // R5-security L1: a demoted owner could copy the client links, which keep working.
  it("after a demotion, tells the other owners; the answer no longer carries clientLinksToReplace", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    noticeMock.mockResolvedValue({ clientLinksToReplace: true });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(200);
    // R9-client-journey L1: how many invite links it turned off, so the Team card drops the one it shows.
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member", joinLinksRevoked: 1 });
    expect(noticeMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      workspaceName: "Acme",
      formerOwnerId: "user-2",
      at: expect.any(Date),
      joinLinksRevoked: 1,
      demoted: true,
    });
  });

  // R8-client-journey L1 / security L2: as on leave, the invite links they made stop working.
  it("a demotion turns off the invite links the demoted owner made, inside the same transaction, after the role change", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    inviteUpdateManyMock.mockResolvedValue({ count: 2 });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(200);
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(inviteUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(inviteUpdateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", createdById: "user-2", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(updateManyMock.mock.invocationCallOrder[0]).toBeLessThan(inviteUpdateManyMock.mock.invocationCallOrder[0]);
    expect(noticeMock).toHaveBeenCalledWith(expect.objectContaining({ joinLinksRevoked: 2, demoted: true }));
  });

  it("turns off no invite link for a promotion, a refused demotion or a raced one", async () => {
    await PATCH(patchReq("owner"), ctx("user-2"));
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(1);
    await PATCH(patchReq("member"), ctx("user-1"));
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 0 });
    await PATCH(patchReq("member"), ctx("user-2"));
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
  });

  it("sends no notice for a promotion, a refused demotion or a raced one", async () => {
    await PATCH(patchReq("owner"), ctx("user-2"));
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(1);
    await PATCH(patchReq("member"), ctx("user-1"));
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 0 });
    await PATCH(patchReq("member"), ctx("user-2"));
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it("allows self-demotion through the same last-owner guard when another owner exists", async () => {
    // Target is the caller themselves (OWNER_CONTEXT.user.id === "user-1").
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 1 });

    const response = await PATCH(patchReq("member"), ctx("user-1"));

    expect(response.status).toBe(200);
    // The Team card reads the client links itself after a demotion (Check 4).
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member", joinLinksRevoked: 1 });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-1", role: "owner" },
      data: { role: "member" },
    });
  });

  it("blocks self-demotion by the same guard when the caller is the last owner (400, no write)", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(1);

    const response = await PATCH(patchReq("member"), ctx("user-1"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: DEMOTE_SOLE_OWNER_MESSAGE });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("returns 404 when a demote's conditional updateMany matches nothing (owner raced away under the lock)", async () => {
    // Before the lock, then the caller and the target inside it, then after the update.
    findFirstMock
      .mockResolvedValueOnce({ role: "owner" })
      .mockResolvedValueOnce({ role: "owner" })
      .mockResolvedValueOnce({ role: "owner" })
      .mockResolvedValueOnce(null);
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 0 });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual(MEMBER_GONE_ANSWER);
  });
});

// KK3 follow-up: a promote or demote that matched nothing may mean the person
// is still there with a role another owner changed meanwhile. Told apart from
// gone, so the card keeps their row.
describe("PATCH when the role changed in the meantime", () => {
  it("promote: still a member of the workspace, now an owner -> 409 roleChanged", async () => {
    findFirstMock.mockResolvedValueOnce({ role: "member" }).mockResolvedValueOnce({ role: "owner" });
    updateManyMock.mockResolvedValue({ count: 0 });

    const response = await PATCH(patchReq("owner"), ctx("user-2"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(ROLE_CHANGED_ANSWER);
    expect(findFirstMock).toHaveBeenLastCalledWith({
      where: { workspaceId: "ws-1", userId: "user-2" },
      select: { role: true },
    });
  });

  it("demote: still in the workspace under the lock, no longer an owner -> 409 roleChanged", async () => {
    noticeMock.mockClear();
    findFirstMock
      .mockResolvedValueOnce({ role: "owner" })
      .mockResolvedValueOnce({ role: "owner" })
      .mockResolvedValueOnce({ role: "member" });
    countMock.mockResolvedValue(2);
    updateManyMock.mockResolvedValue({ count: 0 });

    const response = await PATCH(patchReq("member"), ctx("user-2"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(ROLE_CHANGED_ANSWER);
    expect(noticeMock).not.toHaveBeenCalled();
  });
});

// F3 (2026-11-14 review): the active workspace is one cookie for every tab,
// and one person can be a member of both workspaces, so a Remove, Promote or
// Demote clicked in a tab left on workspace A must not act in workspace B.
describe("members/[userId] and the rendered workspace", () => {
  function nothingChanged() {
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
  }

  it("DELETE 409s another workspace's id, and removes nobody", async () => {
    const response = await DELETE(deleteReq({ workspaceId: "ws-2" }), ctx("user-2"));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    nothingChanged();
  });

  it.each([
    ["no body", null],
    ["a body without the id", {}],
  ])("DELETE 400s %s, and removes nobody", async (_label, body) => {
    const response = await DELETE(deleteReq(body), ctx("user-2"));
    expect(response.status).toBe(400);
    nothingChanged();
  });

  it.each(["owner", "member"])("PATCH to %s 409s another workspace's id, and changes no role", async (role) => {
    const response = await PATCH(patchReq(role, "ws-2"), ctx("user-2"));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    nothingChanged();
  });

  it("PATCH 400s a body without the id, and changes no role", async () => {
    const response = await PATCH(
      new Request("http://localhost", {
        method: "PATCH",
        body: JSON.stringify({ role: "owner" }),
        headers: { "content-type": "application/json" },
      }),
      ctx("user-2"),
    );
    expect(response.status).toBe(400);
    nothingChanged();
  });
});

// R37 security L1 / client-journey L4 / pages L3: Make member is decided from
// the roles read inside the ws-owners lock (both the caller's and the
// target's), by one rule (lib/memberRoleAnswer.ts). `before` is what the
// route read before the lock; `inside` is the workspace once it holds it.
describe("PATCH demote: decided from the roles inside the lock", () => {
  type Roles = Record<string, "owner" | "member">;

  function workspace(before: Roles, inside: Roles) {
    let locked = false;
    executeRawMock.mockImplementation(async () => {
      locked = true;
      return 1;
    });
    findFirstMock.mockImplementation(async ({ where }: { where: { userId: string } }) => {
      const role = (locked ? inside : before)[where.userId];
      return role ? { role } : null;
    });
    countMock.mockImplementation(async ({ where }: { where: { role?: string; userId?: { not: string } } }) => {
      const people = Object.entries(inside);
      if (where.role) return people.filter(([, role]) => role === where.role).length;
      return people.filter(([id]) => id !== where.userId?.not).length;
    });
  }

  const CASES: Array<[string, string, Roles, Roles, number, unknown]> = [
    [
      "the caller was made a member meanwhile: your role changed",
      "user-2",
      { "user-1": "owner", "user-2": "owner" },
      { "user-1": "member", "user-2": "owner" },
      409,
      { error: YOUR_ROLE_CHANGED_MESSAGE, roleChanged: true },
    ],
    [
      "the target stepped down meanwhile: their role changed, never the only-owner sentence",
      "user-2",
      { "user-1": "owner", "user-2": "owner" },
      { "user-1": "owner", "user-2": "member" },
      409,
      ROLE_CHANGED_ANSWER,
    ],
    [
      "the target left meanwhile, the caller alone: gone",
      "user-2",
      { "user-1": "owner", "user-2": "owner" },
      { "user-1": "owner" },
      404,
      MEMBER_GONE_ANSWER,
    ],
    [
      "the real last owner on their own Make member, others here: the Make owner sentence",
      "user-1",
      { "user-1": "owner", "user-2": "owner", "user-3": "member" },
      { "user-1": "owner", "user-3": "member" },
      400,
      { error: DEMOTE_SOLE_OWNER_MESSAGE },
    ],
    [
      "the real last owner on their own Make member, alone: they stay its owner, reload",
      "user-1",
      { "user-1": "owner", "user-2": "owner" },
      { "user-1": "owner" },
      400,
      { error: DEMOTE_ONLY_PERSON_MESSAGE },
    ],
    [
      "a co-owner, both still owners: demoted",
      "user-2",
      { "user-1": "owner", "user-2": "owner" },
      { "user-1": "owner", "user-2": "owner" },
      200,
      { ok: true, role: "member", joinLinksRevoked: 1 },
    ],
  ];

  it.each(CASES)("%s", async (_label, target, before, inside, status, answer) => {
    workspace(before, inside);

    const response = await PATCH(patchReq("member"), ctx(target));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual(answer);
    expect(executeRawMock).toHaveBeenCalledTimes(1);
    // Every role read after the first happens inside the lock.
    const lockAt = executeRawMock.mock.invocationCallOrder[0];
    for (const at of findFirstMock.mock.invocationCallOrder.slice(1)) expect(at).toBeGreaterThan(lockAt);
    for (const at of countMock.mock.invocationCallOrder) expect(at).toBeGreaterThan(lockAt);
    if (status === 200) {
      expect(updateManyMock).toHaveBeenCalledWith({
        where: { workspaceId: "ws-1", userId: target, role: "owner" },
        data: { role: "member" },
      });
    } else {
      expect(updateManyMock).not.toHaveBeenCalled();
      expect(inviteUpdateManyMock).not.toHaveBeenCalled();
    }
  });
});

// R118-P item 5: the connections a person made with their own sign-in keep
// posting on it after they stop being an owner or are removed, so the owners
// are told (after the commit).
describe("members/[userId]: the owners hear about the person's own connections", () => {
  beforeEach(() => {
    leaverNoticeMock.mockReset();
    leaverNoticeMock.mockResolvedValue(undefined);
  });

  it("after a demotion", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    expect((await PATCH(patchReq("member"), ctx("user-2"))).status).toBe(200);
    expect(leaverNoticeMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      workspaceName: "Acme",
      leaverId: "user-2",
      how: "demoted",
      at: expect.any(Date),
    });
    expect(updateManyMock.mock.invocationCallOrder[0]).toBeLessThan(leaverNoticeMock.mock.invocationCallOrder[0]);
  });

  it("after a removal", async () => {
    expect((await DELETE(deleteReq(), ctx("user-2"))).status).toBe(200);
    expect(leaverNoticeMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      workspaceName: "Acme",
      leaverId: "user-2",
      how: "removed",
      at: expect.any(Date),
    });
    expect(deleteManyMock.mock.invocationCallOrder[0]).toBeLessThan(leaverNoticeMock.mock.invocationCallOrder[0]);
  });

  it("not for a promotion, a refused demotion or a removal that matched nothing", async () => {
    await PATCH(patchReq("owner"), ctx("user-2"));
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(1);
    await PATCH(patchReq("member"), ctx("user-1"));
    findFirstMock.mockResolvedValue({ role: "member" });
    deleteManyMock.mockResolvedValue({ count: 0 });
    await DELETE(deleteReq(), ctx("user-2"));
    expect(leaverNoticeMock).not.toHaveBeenCalled();
  });
});

// Red team follow-up 2026-12-24: the body is awaited after the session and role
// were read, so a request held open could finish after the caller was demoted,
// removed or signed out by a reset. Each write asks again in its transaction.
describe("members/[userId]: the caller's authority is read again inside the transaction", () => {
  const WRITES: Array<[string, "owner" | "member", () => Promise<Response>]> = [
    ["promote", "member", () => PATCH(patchReq("owner"), ctx("user-2"))],
    ["demote", "owner", () => PATCH(patchReq("member"), ctx("user-2"))],
    ["remove", "member", () => DELETE(deleteReq(), ctx("user-2"))],
  ];

  function nothingWritten() {
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
    expect(demotedNoticeMock).not.toHaveBeenCalled();
  }

  it.each(WRITES)("%s: signed out meanwhile, the signed-out answer and nothing written", async (_name, targetRole, call) => {
    findFirstMock.mockResolvedValue({ role: targetRole });
    caller.sessionVersion = 1;
    const response = await call();
    expect(response.status).toBe(401);
    expect(response.headers.get("x-signed-out")).toBe("1");
    nothingWritten();
  });

  it.each([WRITES[0], WRITES[2]])("%s: no longer an owner, 409 your role changed and nothing written", async (_name, targetRole, call) => {
    findFirstMock.mockResolvedValue({ role: targetRole });
    for (const role of ["member", null]) {
      caller.role = role;
      const response = await call();
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: YOUR_ROLE_CHANGED_MESSAGE, roleChanged: true });
    }
    nothingWritten();
  });

  it("remove takes the ws-owners lock before it deletes", async () => {
    await DELETE(deleteReq(), ctx("user-2"));
    expect(executeRawMock.mock.calls.map(([, key]) => key)).toEqual(["ws-owners:ws-1"]);
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(deleteManyMock.mock.invocationCallOrder[0]);
  });
});

// Red team follow-up 2026-12-24: a demoted owner was never told.
describe("PATCH demote: the demoted person is told", () => {
  it("names who did it, after the change", async () => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    expect((await PATCH(patchReq("member"), ctx("user-2"))).status).toBe(200);
    expect(demotedNoticeMock).toHaveBeenCalledTimes(1);
    expect(demotedNoticeMock).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      workspaceName: "Acme",
      demotedUserId: "user-2",
      demotedBy: OWNER_CONTEXT.user,
      at: expect.any(Date),
    });
    expect(updateManyMock.mock.invocationCallOrder[0]).toBeLessThan(demotedNoticeMock.mock.invocationCallOrder[0]);
  });

  it("not when they made themselves a member, and not for a promotion", async () => {
    await PATCH(patchReq("owner"), ctx("user-2"));
    findFirstMock.mockResolvedValue({ role: "owner" });
    expect((await PATCH(patchReq("member"), ctx("user-1"))).status).toBe(200);
    expect(demotedNoticeMock).not.toHaveBeenCalled();
  });
});

// Red team 2026-12-24: a stranger can register someone's address, join their
// own workspace with it and make it an owner. The real person then takes over
// that account with a reset, and shares the workspace with the stranger.
describe("PATCH /api/workspaces/members/[userId]: making an owner needs their confirmed email", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const member = (emailVerifiedAt: Date | null, googleLinkedAt: Date | null = null) => ({
    role: "member",
    user: { emailVerifiedAt, googleLinkedAt },
  });

  it("refuses a member whose email is not confirmed, and writes nothing", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    findFirstMock.mockResolvedValue(member(null));

    const response = await PATCH(patchReq("owner"), ctx("user-2"));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "This person hasn't confirmed their email address yet. Once they confirm it, you can make them an owner.",
      code: "EMAIL_UNCONFIRMED",
    });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a confirmed member", "re_test", member(new Date())],
    ["a member linked to Google", "re_test", member(null, new Date())],
    ["an unconfirmed member while the app can't send email", "", member(null)],
  ])("promotes %s", async (_who, key, membership) => {
    vi.stubEnv("RESEND_API_KEY", key);
    findFirstMock.mockResolvedValue(membership);

    expect((await PATCH(patchReq("owner"), ctx("user-2"))).status).toBe(200);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
  });
});

// Red team follow-up 2026-12-24: an owner whose email change can still be undone
// can't step down, but another owner can demote them: a hijacker must not keep
// owner access for the 72 hours.
describe("PATCH demote while the owner's email change can still be undone", () => {
  const until = new Date("2026-12-27T12:00:00.000Z");

  beforeEach(() => {
    findFirstMock.mockResolvedValue({ role: "owner" });
    countMock.mockResolvedValue(2);
    undoWindowMock.mockImplementation(async () => until);
  });
  afterEach(() => {
    undoWindowMock.mockImplementation(async () => null);
  });

  it("themselves: refused under the lock, nothing written or sent", async () => {
    const response = await PATCH(patchReq("member"), ctx("user-1"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "You changed your email recently. You can become a member after December 27, 2026, or undo the change from the link sent to your previous address.",
      undoLock: "step_down",
      until: until.toISOString(),
    });
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(undoWindowMock.mock.invocationCallOrder.at(-1) ?? 0);
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(inviteUpdateManyMock).not.toHaveBeenCalled();
    expect(noticeMock).not.toHaveBeenCalled();
  });

  it("another owner demotes them: it goes through", async () => {
    expect((await PATCH(patchReq("member"), ctx("user-2"))).status).toBe(200);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
  });
});
