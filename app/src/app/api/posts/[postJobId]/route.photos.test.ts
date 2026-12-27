import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

/**
 * Review 27 Dec 2026: a set auto-fill made could hold one wrong photo, and the
 * only way out was to cancel the whole post. PATCH takes photos out of it.
 */
const m = vi.hoisted(() => ({
  context: vi.fn(),
  findFirst: vi.fn(),
  photoRows: vi.fn(),
  // Through the transaction only: a write on the plain client fails the test.
  update: vi.fn(),
  deletePhotos: vi.fn(),
  createPhotos: vi.fn(),
  stamp: vi.fn(),
  leaveOut: vi.fn(),
  notifyOwners: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: m.context }));
vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { findFirst: m.findFirst },
    postJobMedia: { findMany: m.photoRows },
    $transaction: async (run: (tx: unknown) => unknown) =>
      run({
        postJob: { updateMany: m.update },
        postJobMedia: { deleteMany: m.deletePhotos, createMany: m.createPhotos },
        mediaItem: { updateMany: m.stamp },
      }),
  },
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/server/autoFill/leaveOut", () => ({ leaveOutOfAutoFill: m.leaveOut }));
vi.mock("@/server/notifications/approvalRequested", () => ({ notifyOwnersOfApprovalRequest: m.notifyOwners }));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkDailyPostLimit: vi.fn(async () => null) }));
vi.mock("@/server/jobs/coverBlobs", () => ({ queueCoverBlobIfUnused: vi.fn() }));

import { PATCH } from "./route";

const READ_AT = new Date("2026-12-27T08:00:00.000Z");

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1",
    storyOfPostJobId: null,
    status: "scheduled",
    scheduledFor: new Date(Date.now() + 60 * 60 * 1000),
    submittedForApprovalAt: null,
    approvedAt: null,
    baseCaption: "Dawn patrol",
    perPlatformOverrides: null,
    publishMetadata: { targetPlatforms: ["instagram"] },
    mediaItem: { baseCaption: "media caption", perPlatformOverrides: null },
    clientApprovedAt: null,
    updatedAt: READ_AT,
    autoFillRunId: "run-1",
    ...overrides,
  };
}

function patch(body: Record<string, unknown>) {
  const request = { json: async () => ({ workspaceId: "ws-1", ...body }) } as unknown as NextRequest;
  return PATCH(request, { params: Promise.resolve({ postJobId: "job-1" }) });
}

/** The post's photos in order; `types` gives the ones that are not JPG. */
function photosStored(ids: string[], types: Record<string, string> = {}) {
  m.photoRows.mockResolvedValue(
    ids.map((mediaItemId) => ({ mediaItemId, mediaItem: { mimeType: types[mediaItemId] ?? "image/jpeg" } })),
  );
}

function nothingWritten() {
  for (const write of [m.update, m.deletePhotos, m.createPhotos, m.stamp, m.leaveOut]) expect(write).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.context.mockResolvedValue(makeWorkspaceContext());
  // The post itself; then, for "is there a Story half", nothing.
  m.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.id === "job-1" ? row() : null));
  photosStored(["a", "b", "c"]);
  m.update.mockResolvedValue({ count: 1 });
  m.notifyOwners.mockResolvedValue(undefined);
});

function stored(overrides: Record<string, unknown>) {
  m.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    where.id === "job-1" ? row(overrides) : null,
  );
}

describe("PATCH /api/posts/[postJobId] - taking photos out", () => {
  it("removes the first photo: the next one leads, the rest keep their order", async () => {
    const res = await patch({ removePhotoIds: ["a"] });

    expect(res.status).toBe(200);
    expect(m.photoRows).toHaveBeenCalledWith({
      where: { postJobId: "job-1", postJob: { workspaceId: "ws-1" } },
      orderBy: { position: "asc" },
      select: { mediaItemId: true, mediaItem: { select: { mimeType: true } } },
    });
    expect(m.update.mock.calls[0][0].data.mediaItemId).toBe("b");
    expect(m.deletePhotos).toHaveBeenCalledWith({ where: { postJobId: "job-1" } });
    expect(m.createPhotos).toHaveBeenCalledWith({
      data: [
        { postJobId: "job-1", mediaItemId: "b", position: 0 },
        { postJobId: "job-1", mediaItemId: "c", position: 1 },
      ],
    });
    // The retention sweep counts the removed photo's 30 days from today.
    expect(m.stamp.mock.calls).toEqual([
      [{ where: { id: { in: ["a"] }, workspaceId: "ws-1" }, data: { lastUsedAt: expect.any(Date) } }],
    ]);
  });

  it("one photo left is stored as any one-photo post: no rows", async () => {
    expect((await patch({ removePhotoIds: ["c", "a", "a"] })).status).toBe(200);
    expect(m.update.mock.calls[0][0].data.mediaItemId).toBe("b");
    expect(m.deletePhotos).toHaveBeenCalledTimes(1);
    expect(m.createPhotos).not.toHaveBeenCalled();
  });

  it("is pinned to the version it was worked out from, sent or not", async () => {
    await patch({ removePhotoIds: ["a"] });
    expect(m.update.mock.calls[0][0].where).toMatchObject({ id: "job-1", workspaceId: "ws-1", updatedAt: READ_AT });
  });

  it("a post that started publishing or changed meanwhile keeps all its photos", async () => {
    m.update.mockResolvedValue({ count: 0 });
    const res = await patch({ removePhotoIds: ["a"] });
    expect(res.status).toBe(409);
    for (const write of [m.deletePhotos, m.createPhotos, m.stamp, m.leaveOut]) expect(write).not.toHaveBeenCalled();
  });

  it("keeps at least one photo", async () => {
    const res = await patch({ removePhotoIds: ["a", "b", "c"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Keep at least one photo\./);
    nothingWritten();
  });

  it("a photo the post doesn't have, or a post with one photo: 409, nothing written", async () => {
    expect((await patch({ removePhotoIds: ["a", "someone-elses"] })).status).toBe(409);
    photosStored([]);
    expect((await patch({ removePhotoIds: ["a"] })).status).toBe(409);
    nothingWritten();
  });

  // Google gets only the first photo, so a JPG then a WebP was fine to create.
  it("keeps the photo a platform needs: Google can't publish the WebP that would come first", async () => {
    stored({ publishMetadata: { targetPlatforms: ["instagram", "google_business_profile"] } });
    photosStored(["a", "b"], { b: "image/webp" });
    const res = await patch({ removePhotoIds: ["a"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "Google Business Profile can't publish the photos that would be left: JPG or PNG only. Press Put back and choose again, or make a new post without Google Business Profile.",
    );
    nothingWritten();
  });

  it("does not stop an edit over a photo the platform couldn't publish before it either", async () => {
    stored({ publishMetadata: { targetPlatforms: ["google_business_profile"] } });
    photosStored(["a", "b", "c"], { a: "image/webp", b: "image/webp" });
    expect((await patch({ removePhotoIds: ["a"] })).status).toBe(200);
  });

  it.each([["a"], [[]], [[1]], [[""]], [null], [Array.from({ length: 11 }, (_, i) => `p${i}`)]])(
    "refuses removePhotoIds %j",
    async (removePhotoIds) => {
      expect((await patch({ removePhotoIds })).status).toBe(400);
      nothingWritten();
    },
  );

  it("a client's approval was for the photos too, so it is withdrawn", async () => {
    stored({ clientApprovedAt: READ_AT });
    const res = await patch({ removePhotoIds: ["a"] });
    expect(m.update.mock.calls[0][0].data).toMatchObject({ clientApprovedAt: null });
    expect(await res.json()).toMatchObject({ clientApprovedAt: null });
  });

  it("a member's change to an approved post goes back to an owner", async () => {
    m.context.mockResolvedValue(makeWorkspaceContext({ role: "member", requireApproval: true }));
    stored({ approvedAt: READ_AT });
    expect((await patch({ removePhotoIds: ["a"] })).status).toBe(200);
    expect(m.update.mock.calls[0][0].data).toMatchObject({ approvedAt: null, submittedForApprovalAt: expect.any(Date) });
  });

  it("a member's change to a pending post is submitted again; to a plain draft it stays a draft", async () => {
    m.context.mockResolvedValue(makeWorkspaceContext({ role: "member", requireApproval: true }));
    stored({ status: "draft", scheduledFor: null, submittedForApprovalAt: READ_AT });
    expect((await patch({ removePhotoIds: ["a"] })).status).toBe(200);
    const again = m.update.mock.calls[0][0].data.submittedForApprovalAt as Date;
    expect(again.getTime()).toBeGreaterThan(READ_AT.getTime());
    m.update.mockClear();
    stored({ status: "draft", scheduledFor: null });
    expect((await patch({ removePhotoIds: ["a"] })).status).toBe(200);
    expect(m.update.mock.calls[0][0].data).not.toHaveProperty("submittedForApprovalAt");
  });

  it("keeps what auto-fill booked out of later weeks, and leaves a hand-made post's photos alone", async () => {
    await patch({ removePhotoIds: ["a"] });
    expect(m.leaveOut.mock.calls).toEqual([["ws-1", ["a"], "job-1"]]);
    m.leaveOut.mockClear();
    stored({ autoFillRunId: null });
    await patch({ removePhotoIds: ["a"] });
    expect(m.leaveOut).not.toHaveBeenCalled();
  });
});
