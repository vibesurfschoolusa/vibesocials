import { beforeEach, describe, expect, it, vi } from "vitest";

// R111-A: an owner made a member while approval is on has their scheduled,
// unapproved posts held, in the demotion's own transaction, as a new member
// post is held. With approval off nothing is held.
const mocks = vi.hoisted(() => ({
  memberFindFirst: vi.fn(),
  memberFindMany: vi.fn(),
  memberUpdateMany: vi.fn(),
  memberCount: vi.fn(),
  inviteUpdateMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  postJobUpdateMany: vi.fn(),
  postJobFindMany: vi.fn(),
  transaction: vi.fn(),
  requireOwnerContext: vi.fn(),
  checkRateLimit: vi.fn(),
  notice: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    $executeRaw: vi.fn(),
    $queryRaw: async () => [{ sessionVersion: 0, role: "owner" }],
    workspaceMember: {
      findFirst: mocks.memberFindFirst,
      findMany: mocks.memberFindMany,
      updateMany: mocks.memberUpdateMany,
      count: mocks.memberCount,
    },
    workspaceInvite: { updateMany: mocks.inviteUpdateMany },
    workspace: { findUnique: mocks.workspaceFindUnique },
    postJob: { updateMany: mocks.postJobUpdateMany, findMany: mocks.postJobFindMany },
    $transaction: (cb: (tx: unknown) => unknown) => {
      mocks.transaction();
      return cb(prisma);
    },
  };
  return { prisma };
});
vi.mock("@/lib/workspace", () => ({ requireOwnerContext: mocks.requireOwnerContext }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("../formerOwnerNotice", () => ({ noticeOwnersOfFormerOwner: mocks.notice, noticeDemotedOwner: vi.fn() }));
vi.mock("@/server/auth/undoWindow", () => ({ accountUndoWindowUntil: async () => null }));
vi.mock("@/server/billing/payerRefusal", () => ({ payerRefusal: vi.fn() }));
vi.mock("@/server/notifications/approvalRequested", () => ({ notifyOwnersOfApprovalRequest: mocks.notify }));

import { holdForApprovalData } from "@/lib/approval";

import { PATCH } from "./route";

const NOW = new Date("2026-12-05T10:00:00Z");

const OWNER_CONTEXT = {
  user: { id: "owner-1", email: "owner@example.com", name: "Owner", sessionVersion: 0 },
  workspace: { id: "ws-1", name: "Acme" },
  role: "owner" as const,
};

function demote() {
  return PATCH(
    new Request("http://localhost", {
      method: "PATCH",
      body: JSON.stringify({ role: "member", workspaceId: "ws-1" }),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ userId: "owner-2" }) },
  );
}

const heldRow = (id: string) => ({
  id,
  userId: "owner-2",
  scheduledFor: new Date("2026-12-09T09:00:00Z"),
  storyOfPostJobId: null,
  seriesId: null,
  baseCaption: `Caption ${id}`,
  perPlatformOverrides: null,
  publishMetadata: null,
  mediaItem: null,
  user: { id: "owner-2", name: null, email: "owner-2@example.com" },
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireOwnerContext.mockResolvedValue(OWNER_CONTEXT);
  mocks.checkRateLimit.mockResolvedValue({ allowed: true });
  // Before the lock: owner-2 is an owner. Inside it: the caller and the target, both owners.
  mocks.memberFindFirst.mockResolvedValue({ role: "owner" });
  mocks.memberCount.mockResolvedValue(2);
  mocks.memberUpdateMany.mockResolvedValue({ count: 1 });
  mocks.inviteUpdateMany.mockResolvedValue({ count: 0 });
  mocks.memberFindMany.mockResolvedValue([{ userId: "owner-2" }]);
  mocks.postJobUpdateMany.mockResolvedValue({ count: 0 });
  mocks.postJobFindMany.mockResolvedValue([]);
  mocks.notice.mockResolvedValue(undefined);
  mocks.notify.mockResolvedValue(undefined);
});

describe("PATCH /api/workspaces/members/[userId]: made a member while approval is on", () => {
  it("holds that person's scheduled, unapproved posts in the demotion's transaction", async () => {
    mocks.workspaceFindUnique.mockResolvedValue({ requireApproval: true });
    mocks.postJobUpdateMany.mockResolvedValue({ count: 2 });
    mocks.postJobFindMany.mockResolvedValue([heldRow("p1"), heldRow("p2")]);

    const response = await demote();

    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.memberFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "member", userId: { in: ["owner-2"] } },
      select: { userId: true },
    });
    // The posts that qualify, then one write that holds them and the other
    // half of any Feed and Story pair among them (R112-A; the pair rule is
    // tested in lib/approval.hold.test.ts).
    expect(mocks.postJobFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", status: "scheduled", approvedAt: null, userId: { in: ["owner-2"] } },
      select: { id: true, storyOfPostJobId: true },
    });
    expect(mocks.postJobUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ workspaceId: "ws-1" }),
      data: holdForApprovalData(NOW),
    });
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member", joinLinksRevoked: 0, postsHeld: 2 });
  });

  it("tells the owners once, as for a new submission", async () => {
    mocks.workspaceFindUnique.mockResolvedValue({ requireApproval: true });
    mocks.postJobUpdateMany.mockResolvedValue({ count: 2 });
    mocks.postJobFindMany.mockResolvedValue([heldRow("p1"), heldRow("p2")]);

    await demote();

    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        workspaceName: "Acme",
        submitter: { id: "owner-2", name: null, email: "owner-2@example.com" },
        held: { feedPostJobId: "p1" },
      }),
    );
  });

  it("holds nothing when approval is off", async () => {
    mocks.workspaceFindUnique.mockResolvedValue({ requireApproval: false });

    const response = await demote();

    expect(response.status).toBe(200);
    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ ok: true, role: "member", joinLinksRevoked: 0 });
  });

  it("holds nothing when the demotion is refused", async () => {
    mocks.workspaceFindUnique.mockResolvedValue({ requireApproval: true });
    mocks.memberUpdateMany.mockResolvedValue({ count: 0 });

    await demote();

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
  });
});
