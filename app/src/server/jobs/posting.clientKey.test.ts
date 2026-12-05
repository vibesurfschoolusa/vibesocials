import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R105-A fix round 3: the page's key is written on the post's feed job only
 * (the Story half and a series' later posts carry none), so the unique index
 * on (workspaceId, clientKey) refuses a second request for the same post and
 * rolls the whole create back, pair included. A file this workspace already
 * registered is used again instead of a second Media row.
 */

const m = vi.hoisted(() => ({
  mediaItemCreate: vi.fn(),
  mediaItemFindFirst: vi.fn(),
  mediaItemUpdateMany: vi.fn(),
  mediaItemFindUnique: vi.fn(),
  mediaItemUpdate: vi.fn(),
  postJobCreate: vi.fn(),
  postJobResultCreate: vi.fn(),
  connections: vi.fn(),
  executeRaw: vi.fn(),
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
    $executeRaw: m.executeRaw,
    mediaItem: {
      create: m.mediaItemCreate,
      findFirst: m.mediaItemFindFirst,
      updateMany: m.mediaItemUpdateMany,
      findUnique: m.mediaItemFindUnique,
      update: m.mediaItemUpdate,
    },
    socialConnection: { findMany: m.connections },
    postJob: { create: m.postJobCreate },
    postJobResult: { create: m.postJobResultCreate },
    postJobMedia: { createMany: vi.fn() },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

import { createPostJobForExistingMedia, createPostJobOnly } from "./posting";

const media = {
  storageLocation: "https://example.public.blob.vercel-storage.com/a.jpg",
  originalFilename: "a.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 100,
};
const STORY = { targetPlatforms: ["instagram" as const], instagramMetadata: { placement: "story" as const } };
const jobData = (call: number) => (m.postJobCreate.mock.calls[call][0] as { data: Record<string, unknown> }).data;

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  let jobs = 0;
  m.postJobCreate.mockImplementation(async () => ({ id: `job-${(jobs += 1)}` }));
  m.mediaItemCreate.mockResolvedValue({ id: "media-new" });
  m.mediaItemFindFirst.mockResolvedValue(null);
  m.connections.mockResolvedValue([]);
});

describe("the page's key on a post", () => {
  it("is written on the feed job only: the Story half carries none", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "ws-1",
      media,
      baseCaption: "hi",
      targetPlatforms: ["facebook_page", "instagram"],
      intent: "draft",
      story: STORY,
      clientKey: "row-1",
    });
    expect(m.postJobCreate).toHaveBeenCalledTimes(2);
    expect(jobData(0)).toMatchObject({ clientKey: "row-1" });
    expect(jobData(1)).not.toHaveProperty("clientKey");
    expect(jobData(1)).toMatchObject({ storyOfPostJobId: "job-1" });
  });

  it("a series: only its first post carries it", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "ws-1",
      media,
      baseCaption: "hi",
      targetPlatforms: ["x"],
      intent: "scheduled",
      series: { seriesId: "s-1", times: [new Date("2030-01-01T10:00:00Z"), new Date("2030-01-02T10:00:00Z")] },
      clientKey: "row-1",
    });
    expect(jobData(0)).toMatchObject({ clientKey: "row-1" });
    expect(jobData(1)).not.toHaveProperty("clientKey");
  });

  it("a Media item's post: the feed job carries it", async () => {
    m.mediaItemFindUnique.mockResolvedValue({ id: "media-1", workspaceId: "ws-1", mimeType: "image/jpeg", deletedAt: null });
    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "ws-1",
      mediaItemId: "media-1",
      baseCaption: "hi",
      targetPlatforms: ["facebook_page", "instagram"],
      intent: "draft",
      story: STORY,
      clientKey: "row-2",
    });
    expect(jobData(0)).toMatchObject({ clientKey: "row-2" });
    expect(jobData(1)).not.toHaveProperty("clientKey");
  });

  it("no key: none written, as before", async () => {
    await createPostJobOnly({ userId: "user-1", workspaceId: "ws-1", media, baseCaption: "hi", targetPlatforms: ["x"], intent: "draft" });
    expect(jobData(0)).not.toHaveProperty("clientKey");
  });
});

describe("a file this workspace already registered", () => {
  it("is used again: no second Media row", async () => {
    m.mediaItemFindFirst.mockResolvedValue({ id: "media-old" });
    m.mediaItemUpdateMany.mockResolvedValue({ count: 1 });
    const created = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "ws-1",
      media,
      baseCaption: "hi",
      targetPlatforms: ["x"],
      intent: "draft",
    });
    expect(m.mediaItemFindFirst).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", storageLocation: media.storageLocation, deletedAt: null },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    expect(m.mediaItemCreate).not.toHaveBeenCalled();
    expect(jobData(0)).toMatchObject({ mediaItemId: "media-old" });
    expect(created.mediaItemId).toBe("media-old");
  });

  it("removed in the meantime: a new row is made", async () => {
    m.mediaItemFindFirst.mockResolvedValue({ id: "media-old" });
    m.mediaItemUpdateMany.mockResolvedValue({ count: 0 });
    const created = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "ws-1",
      media,
      baseCaption: "hi",
      targetPlatforms: ["x"],
      intent: "draft",
    });
    expect(m.mediaItemCreate).toHaveBeenCalledTimes(1);
    expect(created.mediaItemId).toBe("media-new");
  });
});
