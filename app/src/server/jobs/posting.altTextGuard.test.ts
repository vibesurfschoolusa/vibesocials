import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Red team follow-up 2026-12-24: a description belongs to the photo, so a new
 * post that reuses a photo rewrote what an approved or scheduled post says.
 * With approval on, a member's post may not change it under such a post.
 */

const m = vi.hoisted(() => ({
  mediaItemCreate: vi.fn(),
  mediaItemFindFirst: vi.fn(),
  mediaItemUpdateMany: vi.fn(),
  mediaItemFindUnique: vi.fn(),
  mediaItemUpdate: vi.fn(),
  postJobCreate: vi.fn(),
  postJobFindFirst: vi.fn(),
}));

vi.mock("@/server/usage/usageLog", async (importOriginal) => ({
  FreeRunRefusedError: (await importOriginal<typeof import("@/server/usage/usageLog")>()).FreeRunRefusedError,
  LimitCheckFailedError: (await importOriginal<typeof import("@/server/usage/usageLog")>()).LimitCheckFailedError,
  recordSend: vi.fn(),
  reserveFreeRunsIn: vi.fn(async () => ({ ok: true, written: [] })),
  reserveFreeRuns: vi.fn(),
  sendRecorded: vi.fn(),
  withdrawSend: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    $executeRaw: vi.fn(),
    mediaItem: {
      create: m.mediaItemCreate,
      findFirst: m.mediaItemFindFirst,
      updateMany: m.mediaItemUpdateMany,
      findUnique: m.mediaItemFindUnique,
      update: m.mediaItemUpdate,
    },
    socialConnection: { findMany: vi.fn(async () => []) },
    postJob: { create: m.postJobCreate, findFirst: m.postJobFindFirst },
    postJobMedia: { createMany: vi.fn() },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

import { createPostJobForExistingMedia, createPostJobOnly } from "./posting";

const file = (n: number, altText?: string) => ({
  storageLocation: `https://example.public.blob.vercel-storage.com/${n}.jpg`,
  originalFilename: `${n}.jpg`,
  mimeType: "image/jpeg",
  sizeBytes: 100,
  ...(altText ? { altText } : {}),
});
const REFUSAL =
  "This photo is also in a post that is scheduled, approved or waiting for approval, so only an owner can change its description. Clear the description to keep the photo's current one, or ask an owner.";

const reuse = (extra: object) =>
  createPostJobForExistingMedia({
    userId: "member-1",
    workspaceId: "ws-1",
    mediaItemId: "media-1",
    baseCaption: "hi",
    intent: "draft",
    ...extra,
  });

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  m.postJobCreate.mockResolvedValue({ id: "job-new" });
  m.mediaItemCreate.mockResolvedValue({ id: "media-new" });
  m.mediaItemFindFirst.mockResolvedValue({ id: "media-1" });
  m.mediaItemUpdateMany.mockResolvedValue({ count: 1 });
  m.mediaItemFindUnique.mockResolvedValue({
    id: "media-1", workspaceId: "ws-1", deletedAt: null, mimeType: "image/jpeg", altText: "Approved words.",
  });
  m.postJobFindFirst.mockResolvedValue({ id: "job-approved" });
});

describe("a member's description for a photo another reviewed post uses", () => {
  it("is refused on the reuse path: nothing is written", async () => {
    await expect(reuse({ altText: "New words.", altTextNeedsOwner: true })).rejects.toMatchObject({
      code: "ALT_TEXT_IN_USE",
      message: REFUSAL,
    });
    expect(m.mediaItemUpdate).not.toHaveBeenCalled();
    expect(m.postJobCreate).not.toHaveBeenCalled();
  });

  it("is refused when the same file is sent as a new one, naming the photo of several", async () => {
    m.mediaItemFindFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: "media-1" });
    await expect(
      createPostJobOnly({
        userId: "member-1",
        workspaceId: "ws-1",
        media: file(1, "First."),
        extraMedia: [file(2, "New words.")],
        baseCaption: "hi",
        intent: "draft",
        altTextNeedsOwner: true,
      }),
    ).rejects.toMatchObject({ code: "ALT_TEXT_IN_USE", message: `Photo 2: ${REFUSAL}` });
    expect(m.mediaItemUpdateMany).not.toHaveBeenCalled();
    expect(m.postJobCreate).not.toHaveBeenCalled();
  });

  it("looks in this workspace for scheduled posts and undelivered ones sent for approval, by either photo link", async () => {
    await expect(reuse({ altText: "New words.", altTextNeedsOwner: true })).rejects.toThrow();
    expect(m.postJobFindFirst).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        AND: [
          { OR: [{ mediaItemId: "media-1" }, { media: { some: { mediaItemId: "media-1" } } }] },
          {
            OR: [
              { status: "scheduled" },
              { status: { in: ["draft", "in_progress", "failed"] }, submittedForApprovalAt: { not: null } },
              { status: { in: ["draft", "in_progress", "failed"] }, approvedAt: { not: null } },
            ],
          },
        ],
      },
      select: { id: true },
    });
  });

  it("is written when no such post uses the photo", async () => {
    m.postJobFindFirst.mockResolvedValue(null);
    await reuse({ altText: "New words.", altTextNeedsOwner: true });
    expect(m.mediaItemUpdate.mock.calls[0][0].data).toMatchObject({ altText: "New words." });
  });

  it("goes through when it is the photo's own description, or none is sent", async () => {
    await reuse({ altText: "Approved words.", altTextNeedsOwner: true });
    await reuse({ altTextNeedsOwner: true });
    expect(m.postJobFindFirst).not.toHaveBeenCalled();
    expect(m.postJobCreate).toHaveBeenCalledTimes(2);
  });

  it("an owner, or a workspace without approval, changes it as before", async () => {
    await reuse({ altText: "New words." });
    expect(m.postJobFindFirst).not.toHaveBeenCalled();
    expect(m.mediaItemUpdate.mock.calls[0][0].data).toMatchObject({ altText: "New words." });
  });
});
