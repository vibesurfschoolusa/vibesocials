import { beforeEach, describe, expect, it, vi } from "vitest";

// R111-A: turning approval on holds the scheduled posts members made before,
// and a footer change withdraws the client's approval of scheduled posts. Both
// happen in the save's own transaction, and the save says how many.
const mocks = vi.hoisted(() => ({
  workspaceUpdate: vi.fn(),
  userUpdate: vi.fn(),
  memberFindMany: vi.fn(),
  postJobUpdateMany: vi.fn(),
  postJobFindMany: vi.fn(),
  connectionFindMany: vi.fn(),
  transaction: vi.fn(),
  getWorkspaceContext: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    workspace: { update: mocks.workspaceUpdate, updateMany: vi.fn(), findUnique: vi.fn() },
    user: { update: mocks.userUpdate },
    workspaceMember: { findMany: mocks.memberFindMany },
    postJob: { updateMany: mocks.postJobUpdateMany, findMany: mocks.postJobFindMany },
    socialConnection: { findMany: mocks.connectionFindMany },
    $transaction: (cb: (tx: unknown) => unknown) => {
      mocks.transaction();
      return cb(prisma);
    },
  };
  return { prisma };
});
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: mocks.getWorkspaceContext }));
vi.mock("@/server/notifications/approvalRequested", () => ({ notifyOwnersOfApprovalRequest: mocks.notify }));

import { CLIENT_APPROVAL_WITHDRAWN, CLIENT_APPROVED_SCHEDULED, holdForApprovalData } from "@/lib/approval";

import { POST } from "./route";

const NOW = new Date("2026-12-05T10:00:00Z");

const workspace = (overrides: Record<string, unknown> = {}) => ({
  id: "ws-1",
  name: "Acme",
  companyWebsite: "vibesurf.example",
  defaultHashtags: "#surf",
  websiteLine: null,
  requireApproval: false,
  ...overrides,
});

const ownerContext = (overrides: Record<string, unknown> = {}) => ({
  user: { id: "owner-1", email: "owner@example.com", name: "Owner" },
  workspace: workspace(overrides),
  role: "owner" as const,
});

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-1", ...body }),
    }),
  );
}

function heldRow(id: string, userId: string, storyOf: string | null = null) {
  return {
    id,
    userId,
    scheduledFor: new Date("2026-12-09T09:00:00Z"),
    storyOfPostJobId: storyOf,
    seriesId: null,
    baseCaption: `Caption ${id}`,
    perPlatformOverrides: null,
    publishMetadata: null,
    mediaItem: null,
    user: { id: userId, name: null, email: `${userId}@example.com` },
  };
}

/** Scheduled posts the client approved, as the withdrawal reads them. */
let clientApproved: Array<{ id: string; publishMetadata: unknown; mediaItemId: string | null }> = [];
/** The posts the hold read back. */
let heldRows: ReturnType<typeof heldRow>[] = [];

const feedPost = (id: string) => ({ id, publishMetadata: { targetPlatforms: ["instagram"] }, mediaItemId: "m" });
const storyOnlyPost = (id: string) => ({
  id,
  publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } },
  mediaItemId: "m",
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const mock of Object.values(mocks)) mock.mockReset();
  clientApproved = [];
  heldRows = [];
  mocks.workspaceUpdate.mockResolvedValue({});
  mocks.userUpdate.mockResolvedValue({});
  mocks.memberFindMany.mockResolvedValue([{ userId: "member-1" }, { userId: "member-2" }]);
  mocks.postJobUpdateMany.mockResolvedValue({ count: 0 });
  mocks.postJobFindMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    "clientApprovedAt" in where ? clientApproved : heldRows,
  );
  mocks.connectionFindMany.mockResolvedValue([]);
  mocks.notify.mockResolvedValue(undefined);
});

describe("POST /api/settings: approval switched on", () => {
  it("holds the members' scheduled, unapproved posts in the same transaction, marked as a new submission", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    mocks.postJobUpdateMany.mockResolvedValue({ count: 3 });
    heldRows = [heldRow("p1", "member-1"), heldRow("p2", "member-1"), heldRow("p3", "member-2")];

    const response = await post({ requireApproval: true });

    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.workspaceUpdate).toHaveBeenCalledWith({ where: { id: "ws-1" }, data: { requireApproval: true } });
    // Only members: the owners' own posts are never in the list.
    expect(mocks.memberFindMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", role: "member" }, select: { userId: true } });
    // The posts that qualify, then one write that holds them and the other
    // half of any Feed and Story pair among them (R112-A; the pair rule is
    // tested in lib/approval.hold.test.ts).
    expect(mocks.postJobFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", status: "scheduled", approvedAt: null, userId: { in: ["member-1", "member-2"] } },
      select: { id: true, storyOfPostJobId: true },
    });
    expect(mocks.postJobUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ workspaceId: "ws-1" }),
      data: holdForApprovalData(NOW),
    });
    await expect(response.json()).resolves.toEqual({
      success: true,
      postsHeld: 3,
      notice: "3 posts members had already scheduled now wait for an owner's approval in the Queue.",
    });
  });

  it("emails the owners once per member whose posts were held", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    mocks.postJobUpdateMany.mockResolvedValue({ count: 3 });
    heldRows = [heldRow("p1", "member-1"), heldRow("p2", "member-1"), heldRow("p3", "member-2")];

    await post({ requireApproval: true });

    expect(mocks.notify).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", workspaceName: "Acme", held: { feedPostJobId: "p1" } }),
    );
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ held: { feedPostJobId: "p3" } }));
  });

  it("says one post in the singular, counting a Feed and Story post once", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    mocks.postJobUpdateMany.mockResolvedValue({ count: 2 });
    heldRows = [heldRow("feed", "member-1"), heldRow("story", "member-1", "feed")];

    const response = await post({ requireApproval: true });

    await expect(response.json()).resolves.toEqual({
      success: true,
      postsHeld: 1,
      notice: "1 post a member had already scheduled now waits for an owner's approval in the Queue.",
    });
  });

  it("says nothing extra when no post was waiting to be held", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());

    const response = await post({ requireApproval: true });

    await expect(response.json()).resolves.toEqual({ success: true });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("holds nothing when approval was already on", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext({ requireApproval: true }));

    await post({ requireApproval: true });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
  });

  it("holds nothing when approval is turned off", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext({ requireApproval: true }));

    await post({ requireApproval: false });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/settings: a footer change withdraws client approvals", () => {
  it("withdraws the client's approval of the scheduled posts that show the footer, with the edit's withdrawal", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    clientApproved = [feedPost("a"), feedPost("b")];
    mocks.postJobUpdateMany.mockResolvedValue({ count: 2 });

    const response = await post({ companyWebsite: "new.example" });

    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.postJobUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["a", "b"] }, workspaceId: "ws-1", ...CLIENT_APPROVED_SCHEDULED },
      data: CLIENT_APPROVAL_WITHDRAWN,
    });
    await expect(response.json()).resolves.toEqual({
      success: true,
      clientApprovalsWithdrawn: 2,
      notice:
        "The footer changed, so your client's approval was withdrawn on 2 scheduled posts. The review link shows them with the new footer for them to approve again; they still go out at their time.",
    });
  });

  it.each([
    ["the hashtags", { defaultHashtags: "#waves" }],
    ["the Website line", { websiteLine: "Book at" }],
  ])("withdraws for a change to %s", async (_name, body) => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    clientApproved = [feedPost("a")];
    mocks.postJobUpdateMany.mockResolvedValue({ count: 1 });

    const response = await post(body);

    await expect(response.json()).resolves.toMatchObject({
      clientApprovalsWithdrawn: 1,
      notice:
        "The footer changed, so your client's approval was withdrawn on 1 scheduled post. The review link shows it with the new footer for them to approve again; it still goes out at its time.",
    });
  });

  it("withdraws when the tracking tags are switched on: each platform's link changes", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext({ trackWebsiteLinks: false }));
    clientApproved = [feedPost("a")];
    mocks.postJobUpdateMany.mockResolvedValue({ count: 1 });

    const response = await post({ trackWebsiteLinks: true });

    expect(mocks.postJobUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["a"] }, workspaceId: "ws-1", ...CLIENT_APPROVED_SCHEDULED },
      data: CLIENT_APPROVAL_WITHDRAWN,
    });
    await expect(response.json()).resolves.toMatchObject({ clientApprovalsWithdrawn: 1 });
  });

  it("withdraws nothing when the tracking tags change with no website set", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext({ companyWebsite: null, trackWebsiteLinks: false }));
    clientApproved = [feedPost("a")];

    await post({ trackWebsiteLinks: true });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
  });

  it("keeps the approval of a Story-only post, which shows no footer", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    clientApproved = [feedPost("feed"), storyOnlyPost("story")];
    mocks.postJobUpdateMany.mockResolvedValue({ count: 1 });

    const response = await post({ defaultHashtags: "#waves" });

    expect(mocks.postJobUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.postJobUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["feed"] }, workspaceId: "ws-1", ...CLIENT_APPROVED_SCHEDULED },
      data: CLIENT_APPROVAL_WITHDRAWN,
    });
    await expect(response.json()).resolves.toMatchObject({ clientApprovalsWithdrawn: 1 });
  });

  it("withdraws nothing when only Story-only posts were approved", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    clientApproved = [storyOnlyPost("story")];

    const response = await post({ defaultHashtags: "#waves" });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ success: true });
  });

  it("withdraws nothing when the footer is saved as it was", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());

    const response = await post({ companyWebsite: "vibesurf.example", defaultHashtags: "#surf" });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ success: true });
  });

  it("withdraws nothing for a change to an unrelated setting", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());

    await post({ brandVoice: "Friendly and short", notifyOnPostComplete: false });

    expect(mocks.postJobUpdateMany).not.toHaveBeenCalled();
  });

  it("says both counts when one save does both", async () => {
    mocks.getWorkspaceContext.mockResolvedValue(ownerContext());
    mocks.postJobUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 4 });
    heldRows = [heldRow("p1", "member-1")];
    clientApproved = [feedPost("a"), feedPost("b"), feedPost("c"), feedPost("d")];

    const response = await post({ requireApproval: true, defaultHashtags: "#waves" });

    await expect(response.json()).resolves.toEqual({
      success: true,
      postsHeld: 1,
      clientApprovalsWithdrawn: 4,
      notice:
        "1 post a member had already scheduled now waits for an owner's approval in the Queue. The footer changed, so your client's approval was withdrawn on 4 scheduled posts. The review link shows them with the new footer for them to approve again; they still go out at their time.",
    });
  });
});
