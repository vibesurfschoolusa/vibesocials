import type { MediaItem, Platform, SocialConnection } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// settings/route.test.ts / googleTokens.test.ts). posting.ts imports
// `@/lib/db` (a real `new PrismaClient()`) at module scope, so it must be
// mocked before posting.ts is imported below. Team Workspaces (Task 5):
// posting.ts no longer imports `@/lib/workspace` — every create-helper takes
// `workspaceId` as an explicit param instead of resolving it internally.
const {
  findUniqueMock,
  mediaItemCreateMock,
  mediaItemUpdateMock,
  mediaItemFindManyMock,
  mediaItemUpdateManyMock,
  findManyConnectionsMock,
  postJobCreateMock,
  postJobResultCreateMock,
  executeRawMock,
  postJobMediaCreateManyMock,
  recordSendMock,
  reserveInMock,
} = vi.hoisted(() => ({
  // Like the old recordSend mock: writes nothing unless a test says so.
  reserveInMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ ok: true, written: [] as string[] })),
  findUniqueMock: vi.fn(),
  mediaItemCreateMock: vi.fn(),
  mediaItemUpdateMock: vi.fn(),
  mediaItemFindManyMock: vi.fn(),
  mediaItemUpdateManyMock: vi.fn(),
  findManyConnectionsMock: vi.fn(),
  postJobCreateMock: vi.fn(),
  postJobResultCreateMock: vi.fn(),
  executeRawMock: vi.fn(),
  postJobMediaCreateManyMock: vi.fn(),
  recordSendMock: vi.fn(),
}));

// Review of T1, item 1: a post going out now reserves its runs in the create
// transaction; usageLog.caps.test.ts covers the counting and the lock.
vi.mock("@/server/usage/usageLog", async (importOriginal) => ({
  FreeRunRefusedError: (await importOriginal<typeof import("@/server/usage/usageLog")>()).FreeRunRefusedError,
  LimitCheckFailedError: (await importOriginal<typeof import("@/server/usage/usageLog")>()).LimitCheckFailedError,
  recordSend: recordSendMock,
  reserveFreeRunsIn: reserveInMock,
  reserveFreeRuns: vi.fn(),
  sendRecorded: vi.fn(),
  withdrawSend: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  // The reuse helper runs its writes inside `prisma.$transaction(cb)` after a
  // `$executeRaw` FOR UPDATE lock; the mock invokes the callback with the same
  // client, so `tx.<model>.<op>` resolves to these same mocks.
  const prisma: Record<string, unknown> = {
    $executeRaw: executeRawMock,
    mediaItem: {
      create: mediaItemCreateMock,
      findUnique: findUniqueMock,
      update: mediaItemUpdateMock,
      findMany: mediaItemFindManyMock,
      updateMany: mediaItemUpdateManyMock,
      // R105-A: no file of these tests was registered before.
      findFirst: async () => null,
    },
    socialConnection: {
      findMany: findManyConnectionsMock,
    },
    postJob: {
      create: postJobCreateMock,
    },
    postJobResult: {
      create: postJobResultCreateMock,
    },
    postJobMedia: {
      createMany: postJobMediaCreateManyMock,
    },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

import {
  assertMediaItemReusable,
  buildPostJobCreateData,
  buildPublishEvent,
  buildPublishMetadataSnapshot,
  buildRetryEvent,
  createPostJobForExistingMedia,
  createPostJobOnly,
  immediateStoryCanSend,
  MediaItemUnavailableError,
  resolvePlatformCaptions,
  resolvePostCaptionSource,
} from "./posting";
import { PostTargetingError } from "@/lib/postTargets";
import { LIMIT_CHECK_FAILED_CODE, LIMIT_CHECK_FAILED_MESSAGE } from "@/lib/usageLimits";
import { FreeRunRefusedError, LimitCheckFailedError } from "@/server/usage/usageLog";


function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: "media-1",
    userId: "user-1",
    workspaceId: "workspace-1",
    storageLocation: "https://example.public.blob.vercel-storage.com/foo.mp4",
    originalFilename: "foo.mp4",
    // A VIDEO by default: the fan-out tests use youtube/tiktok connections, and
    // since the 2026-11-01 audit a platform whose client rejects the media type
    // is refused / skipped. Video is accepted by every platform except
    // facebook_page; tests about compatibility set mimeType explicitly.
    mimeType: "video/mp4",
    sizeBytes: 1024,
    baseCaption: "Original caption",
    perPlatformOverrides: null,
    metadata: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    deletedAt: null,
    lastUsedAt: null,
    altText: null,
    autoFillSkippedAt: null,
    pictureWords: null,
    ...overrides,
  };
}

function makeConnection(overrides: Partial<SocialConnection> = {}): SocialConnection {
  return {
    id: "conn-1",
    userId: "user-1",
    workspaceId: "workspace-1",
    platform: "x",
    accessToken: "token",
    refreshToken: null,
    expiresAt: null,
    accountIdentifier: "acct-1",
    scopes: null,
    metadata: null,
    needsReconnect: false,
    lastRefreshErrorCode: null,
    refreshFailedAt: null,
    reconnectEmailedAt: null,
    expiryWarnedFor: null,
    refreshExpiresAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

// Team Workspaces (Task 5) — assertMediaItemReusable is now WORKSPACE-scoped,
// not uploader-scoped: reuse is allowed across members of the same
// workspace, and rejected across workspaces regardless of who uploaded.
describe("assertMediaItemReusable (pure workspace/deletedAt guard)", () => {
  it("throws NOT_FOUND when the item is null (no such row)", () => {
    expect(() => assertMediaItemReusable(null, "workspace-1")).toThrow(
      MediaItemUnavailableError,
    );
    try {
      assertMediaItemReusable(null, "workspace-1");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MediaItemUnavailableError);
      expect((error as MediaItemUnavailableError).code).toBe("NOT_FOUND");
    }
  });

  it("throws NOT_FOUND (not a leaked 'exists but not yours') when the item belongs to a different workspace", () => {
    try {
      assertMediaItemReusable(
        { workspaceId: "someone-elses-workspace", deletedAt: null },
        "workspace-1",
      );
      expect.unreachable();
    } catch (error) {
      expect((error as MediaItemUnavailableError).code).toBe("NOT_FOUND");
    }
  });

  it("throws MEDIA_DELETED when the item is in-workspace but soft-deleted", () => {
    try {
      assertMediaItemReusable(
        { workspaceId: "workspace-1", deletedAt: new Date("2026-01-01T00:00:00Z") },
        "workspace-1",
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MediaItemUnavailableError);
      expect((error as MediaItemUnavailableError).code).toBe("MEDIA_DELETED");
    }
  });

  it("does not throw for an in-workspace, non-deleted item", () => {
    expect(() =>
      assertMediaItemReusable({ workspaceId: "workspace-1", deletedAt: null }, "workspace-1"),
    ).not.toThrow();
  });
});

// R8-publishing L2: the Story of a Post now counts toward the limits only when it can send.
describe("immediateStoryCanSend", () => {
  const story = { targetPlatforms: ["instagram"] as Platform[], instagramMetadata: { placement: "story" as const } };

  beforeEach(() => {
    findManyConnectionsMock.mockReset();
  });

  it("is true with a healthy connection the post goes to, the rule its results are made by", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-ig", platform: "instagram" })]);
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: ["instagram"] })).resolves.toBe(true);
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: undefined })).resolves.toBe(true);
    expect(findManyConnectionsMock).toHaveBeenCalledWith({ where: { workspaceId: "workspace-1" } });
  });

  it("is false when its platform needs reconnecting, is not connected, or is not chosen", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-ig", platform: "instagram", needsReconnect: true })]);
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: ["instagram"] })).resolves.toBe(false);
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-fb", platform: "facebook_page" })]);
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: undefined })).resolves.toBe(false);
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-ig", platform: "instagram" })]);
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: ["facebook_page"] })).resolves.toBe(false);
  });

  it("counts the Story when the connections cannot be read (the limit errs on the safe side)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    findManyConnectionsMock.mockRejectedValue(new Error("db down"));
    await expect(immediateStoryCanSend({ workspaceId: "workspace-1", story, targetPlatforms: ["instagram"] })).resolves.toBe(true);
  });
});

describe("createPostJobOnly (Task 7 — per-post platform targeting)", () => {
  const media = {
    storageLocation: "https://example.public.blob.vercel-storage.com/foo.mp4",
    originalFilename: "foo.mp4",
    // Video: accepted by every platform these tests fan out to (see makeMediaItem).
    mimeType: "video/mp4",
    sizeBytes: 1024,
  };

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();

    mediaItemCreateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  // Review of T1, item 1: the runs are reserved inside the create transaction, under the lock.
  it("reserves the run of a post going out now in its create transaction; none for a scheduled one or one with nothing to send", async () => {
    reserveInMock.mockClear();
    reserveInMock.mockResolvedValueOnce({ ok: true, written: ["job-1"] });
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-yt", platform: "youtube" })]);

    const created = await createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media, baseCaption: "hello" });
    expect(reserveInMock).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: "workspace-1",
      postJobIds: ["job-1"],
      at: expect.any(Date),
      check: "now",
      viewerUserId: "user-1",
    });
    expect(created.sendsWritten).toEqual({ postJobIds: ["job-1"], day: expect.any(Date) });
    expect(recordSendMock).not.toHaveBeenCalled();

    reserveInMock.mockClear();
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T10:00:00Z"),
    });
    expect(reserveInMock).not.toHaveBeenCalled();

    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-yt", platform: "youtube", needsReconnect: true })]);
    await createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media, baseCaption: "hello" });
    expect(reserveInMock).not.toHaveBeenCalled();
  });

  it("weekly auto-fill's picture: stores its words on the file and the run on the post, and neither on any other", async () => {
    const at = new Date("2030-01-01T10:00:00Z");
    const picture = { ...media, mimeType: "image/jpeg", altText: "Board rental. All sizes", pictureWords: "Board rental" };
    const params = { userId: "user-1", workspaceId: "workspace-1", baseCaption: "hello", intent: "scheduled" as const, scheduledFor: at };
    await createPostJobOnly({ ...params, media: picture, targetPlatforms: ["instagram"], autoFillRunId: "run-1" });
    expect(mediaItemCreateMock.mock.calls[0][0].data).toMatchObject({ altText: "Board rental. All sizes", pictureWords: "Board rental" });
    expect(postJobCreateMock.mock.calls[0][0].data).toMatchObject({ autoFillRunId: "run-1", scheduledFor: at, status: "scheduled" });

    await createPostJobOnly({ ...params, media });
    expect(mediaItemCreateMock.mock.calls[1][0].data).not.toHaveProperty("pictureWords");
    expect(postJobCreateMock.mock.calls[1][0].data).not.toHaveProperty("autoFillRunId");
  });

  it("a refused reservation throws FreeRunRefusedError, so the create transaction rolls back", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-yt", platform: "youtube" })]);
    const refusal = { error: "Vibe Socials has reached its daily limit of posts for the whole service.", code: "SERVICE_DAILY_POST_LIMIT" };
    reserveInMock.mockResolvedValueOnce({ ok: false, refusal, ceiling: true } as never);
    const attempt = createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media, baseCaption: "hello" });
    await expect(attempt).rejects.toBeInstanceOf(FreeRunRefusedError);
    await expect(attempt).rejects.toMatchObject({ refusal });
  });

  // R9-new-customer L2: today's limits could not be checked, so nothing is created and the route answers 503.
  it("a reservation that fails (the lock waited too long, a database error) throws LimitCheckFailedError", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-yt", platform: "youtube" })]);
    executeRawMock.mockReset();
    const order: string[] = [];
    executeRawMock.mockImplementation(async (strings: TemplateStringsArray) => {
      order.push(strings.join("?"));
      return 0;
    });
    reserveInMock.mockImplementationOnce(async () => {
      order.push("reserve");
      throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    });
    const attempt = createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media, baseCaption: "hello" });
    await expect(attempt).rejects.toBeInstanceOf(LimitCheckFailedError);
    await expect(attempt).rejects.toMatchObject({
      refusal: { error: LIMIT_CHECK_FAILED_MESSAGE, code: LIMIT_CHECK_FAILED_CODE },
    });
    // The wait for the service-wide lock is bounded inside the create transaction, before the reservation.
    expect(order).toEqual(["SET LOCAL lock_timeout = '8s'", "reserve"]);
    executeRawMock.mockReset();
  });

  // R8-publishing M1: a Post now with nothing it can send needs no publish run.
  it("says which jobs of a Post now have nothing to send, so the route sends no event for them", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-li", platform: "linkedin" })]);
    const nothing = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
      targetPlatforms: ["x"],
    });
    expect(nothing.unsent).toEqual(["job-1"]);

    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-yt", platform: "youtube" })]);
    const sending = await createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media, baseCaption: "hello" });
    expect(sending).not.toHaveProperty("unsent");

    // Feed and Story: the feed can go, the Story's only platform needs reconnecting.
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-fb", platform: "facebook_page" }),
      makeConnection({ id: "conn-ig", platform: "instagram", needsReconnect: true }),
    ]);
    postJobCreateMock.mockResolvedValueOnce({ id: "job-1" }).mockResolvedValueOnce({ id: "story-1" });
    const pair = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: { ...media, mimeType: "image/jpeg" },
      baseCaption: "hello",
      targetPlatforms: ["facebook_page", "instagram"],
      story: { targetPlatforms: ["instagram"], instagramMetadata: { placement: "story" } },
    });
    expect(pair).toMatchObject({ postJobId: "job-1", storyPostJobId: "story-1", unsent: ["story-1"] });

    // Scheduled posts make their results when due: nothing to say yet.
    const later = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
      targetPlatforms: ["x"],
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T10:00:00Z"),
    });
    expect(later).not.toHaveProperty("unsent");
  });

  it("targetPlatforms narrows the fan-out to only the matching connection", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
      makeConnection({ id: "conn-tt", platform: "tiktok" }),
    ]);

    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
      targetPlatforms: ["youtube"],
    });

    expect(postJobResultCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobResultCreateMock).toHaveBeenCalledWith({
      data: {
        postJobId: "job-1",
        // 2026-11-01 scale audit (db M5): the denormalized workspace, so
        // publish-health reads a workspace-scoped index instead of joining PostJob.
        workspaceId: "workspace-1",
        platform: "youtube",
        socialConnectionId: "conn-yt",
        status: "pending",
      },
    });
    expect(result.resultIds).toEqual(["result-youtube"]);
  });

  // G1 (R2 H1): a chosen platform with no connection gets a failed row, as a
  // scheduled post does; the 400 is kept for a workspace with nothing connected.
  it("a chosen platform that is not connected gets a failed CONNECTION_GONE row", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
      targetPlatforms: ["x"],
    });

    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data)).toEqual([
      {
        postJobId: "job-1",
        workspaceId: "workspace-1",
        platform: "x",
        socialConnectionId: null,
        status: "failed",
        errorCode: "CONNECTION_GONE",
        errorMessage: "X is no longer connected. Connect it in Settings, then retry.",
      },
    ]);
    expect(postJobCreateMock.mock.calls[0][0].data.status).toBe("failed");
  });

  it("throws NO_CONNECTIONS when the workspace has nothing connected at all", async () => {
    findManyConnectionsMock.mockResolvedValue([]);

    await expect(
      createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media,
        baseCaption: "hello",
        targetPlatforms: ["x"],
      }),
    ).rejects.toThrow("NO_CONNECTIONS");

    expect(mediaItemCreateMock).not.toHaveBeenCalled();
    expect(postJobCreateMock).not.toHaveBeenCalled();
    expect(postJobResultCreateMock).not.toHaveBeenCalled();
  });

  it("targetPlatforms undefined creates a result for every connection (legacy behavior preserved)", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-x", platform: "x" }),
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
    });

    expect(postJobResultCreateMock).toHaveBeenCalledTimes(2);
    expect(result.resultIds).toEqual(["result-x", "result-youtube"]);
    // Every result of the fan-out carries the workspace, not just the first.
    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data.workspaceId)).toEqual([
      "workspace-1",
      "workspace-1",
    ]);
  });

  // Team Workspaces (Task 5): pin the workspaceId stamping on BOTH rows this
  // helper creates — now the caller's EXPLICIT param, not something resolved
  // internally — and pin the connection fan-out to the SAME workspaceId, so a
  // regression that drops the stamp or reverts the fan-out to `userId` fails
  // here, mirroring the createPostJobForExistingMedia assertion further down.
  it("stamps the passed workspaceId on both the MediaItem and the PostJob, and fans out connections by workspaceId", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection()]);

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media,
      baseCaption: "hello",
    });

    // G1: dead connections too; their platforms get a failed row.
    expect(findManyConnectionsMock).toHaveBeenCalledWith({
      where: { workspaceId: "workspace-1" },
    });
    expect(mediaItemCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-1",
        workspaceId: "workspace-1",
      }),
    });
    expect(postJobCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-1",
        workspaceId: "workspace-1",
      }),
    });
  });

  it("snapshots the post's Google options on the job (2026-11-10)", async () => {
    const googleMetadata = {
      postType: "offer" as const,
      offer: { title: "Deal", startDate: "2030-01-01", endDate: "2030-01-02" },
    };

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: { ...media, mimeType: "image/jpeg" },
      baseCaption: "hello",
      intent: "draft",
      googleMetadata,
    });

    expect(postJobCreateMock.mock.calls[0][0].data.publishMetadata).toEqual({
      googleBusinessProfile: googleMetadata,
    });
  });

  it("stores the video's cover on the job (V1)", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: { ...media, mimeType: "video/mp4" },
      baseCaption: "hello",
      intent: "draft",
      cover: { imageUrl: "https://blob.example.com/cover.jpg" },
    });

    expect(postJobCreateMock.mock.calls[0][0].data.coverImageUrl).toBe("https://blob.example.com/cover.jpg");
  });

  it("snapshots a Story placement on the job (2026-11-10)", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: { ...media, mimeType: "image/jpeg" },
      baseCaption: "hello",
      intent: "draft",
      instagramMetadata: { placement: "story" },
      facebookMetadata: { placement: "story" },
    });

    expect(postJobCreateMock.mock.calls[0][0].data.publishMetadata).toEqual({
      instagram: { placement: "story" },
      facebook: { placement: "story" },
    });
  });

});

describe("createPostJobForExistingMedia", () => {
  beforeEach(() => {
    findUniqueMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();

    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  // Team Workspaces (Task 5): reuse eligibility is now WORKSPACE-scoped, not
  // uploader-scoped — a different workspace 404s regardless of userId.
  it("throws MediaItemUnavailableError (NOT_FOUND) and never creates a PostJob when the item belongs to a different workspace", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "someone-elses-workspace" }));

    await expect(
      createPostJobForExistingMedia({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        baseCaption: "hello",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(postJobCreateMock).not.toHaveBeenCalled();
    expect(findManyConnectionsMock).not.toHaveBeenCalled();
  });

  // Complement of the above: a DIFFERENT uploader in the SAME workspace must
  // be allowed to reuse the item — proves the guard checks workspace
  // membership, not who originally uploaded it (design §1 permission matrix:
  // any member may use the shared library).
  it("allows reuse when the item was uploaded by a different workspace member, as long as the workspace matches", async () => {
    findUniqueMock.mockResolvedValue(
      makeMediaItem({ userId: "teammate-2", workspaceId: "workspace-1" }),
    );
    findManyConnectionsMock.mockResolvedValue([makeConnection()]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1", // acting member, NOT the item's uploader
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    expect(result.postJobId).toBe("job-1");
    expect(postJobCreateMock).toHaveBeenCalled();
  });

  describe("with more photos from Media (auto-fill's photo sets)", () => {
    const params = {
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "p2",
      morePhotoIds: ["p3", "p1"],
      baseCaption: "hello",
      intent: "scheduled" as const,
      scheduledFor: new Date("2030-01-01T00:00:00Z"),
    };
    const rows = (over: Record<string, Partial<MediaItem>> = {}) => {
      const all = ["p1", "p2", "p3"].map((id) => makeMediaItem({ id, workspaceId: "workspace-1", mimeType: "image/jpeg", ...over[id] }));
      findUniqueMock.mockImplementation(async ({ where }: { where: { id: string } }) => all.find((row) => row.id === where.id) ?? null);
      mediaItemFindManyMock.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => all.filter((row) => where.id.in.includes(row.id)));
    };
    beforeEach(() => {
      executeRawMock.mockReset();
      postJobMediaCreateManyMock.mockReset();
      mediaItemUpdateManyMock.mockReset();
    });

    it("writes the photos in the post's order and stamps them all as used", async () => {
      rows();
      await createPostJobForExistingMedia(params);
      expect(postJobCreateMock.mock.calls[0][0].data.mediaItemId).toBe("p2");
      expect(postJobMediaCreateManyMock).toHaveBeenCalledWith({
        data: ["p2", "p3", "p1"].map((mediaItemId, position) => ({ postJobId: "job-1", mediaItemId, position })),
      });
      expect(mediaItemUpdateMock.mock.calls[0][0].where).toEqual({ id: "p2" });
      expect(mediaItemUpdateManyMock).toHaveBeenCalledWith({
        where: { id: { in: ["p3", "p1"] }, workspaceId: "workspace-1" },
        data: { lastUsedAt: expect.any(Date) },
      });
    });

    it("locks them all in one statement, in id order", async () => {
      rows();
      await createPostJobForExistingMedia(params);
      expect(executeRawMock).toHaveBeenCalledTimes(1);
      expect((executeRawMock.mock.calls[0][0] as TemplateStringsArray).join("?")).toContain("ORDER BY id FOR UPDATE");
      expect(executeRawMock.mock.calls[0][1].values).toEqual(["p2", "p3", "p1"]);
    });

    it.each([
      ["another workspace's", { workspaceId: "other" }, { code: "NOT_FOUND" }],
      ["a deleted", { deletedAt: new Date() }, { code: "MEDIA_DELETED" }],
      ["a video as a", { mimeType: "video/mp4" }, { message: expect.stringContaining("only JPG, PNG and WebP") }],
    ])("refuses %s later photo and creates nothing", async (_name, over, error) => {
      rows({ p1: over });
      await expect(createPostJobForExistingMedia(params)).rejects.toMatchObject(error);
      expect(postJobCreateMock).not.toHaveBeenCalled();
    });

    it("a post of one file still writes no photo rows", async () => {
      rows();
      await createPostJobForExistingMedia({ ...params, morePhotoIds: undefined });
      expect(postJobMediaCreateManyMock).not.toHaveBeenCalled();
      expect(mediaItemUpdateManyMock).not.toHaveBeenCalled();
    });
  });

  it("snapshots the post's Google options on the reuse job (2026-11-10)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1" }));
    const googleMetadata = { postType: "update" as const, button: { type: "CALL" as const } };

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T00:00:00Z"),
      googleMetadata,
    });

    expect(postJobCreateMock.mock.calls[0][0].data.publishMetadata).toEqual({
      googleBusinessProfile: googleMetadata,
    });
  });

  it("stores the video's cover on the reuse job (V1)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "video/mp4" }));

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T00:00:00Z"),
      cover: { timeMs: 700 },
    });

    expect(postJobCreateMock.mock.calls[0][0].data.coverTimeMs).toBe(700);
  });

  it("snapshots a Story placement on the reuse job (2026-11-10)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1" }));

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      intent: "draft",
      instagramMetadata: { placement: "story" },
    });

    expect(postJobCreateMock.mock.calls[0][0].data.publishMetadata).toEqual({
      instagram: { placement: "story" },
    });
  });

  it("throws MediaItemUnavailableError and never creates a PostJob when the item was deleted", async () => {
    findUniqueMock.mockResolvedValue(
      makeMediaItem({ deletedAt: new Date("2026-02-01T00:00:00Z") }),
    );

    await expect(
      createPostJobForExistingMedia({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        baseCaption: "hello",
      }),
    ).rejects.toMatchObject({ code: "MEDIA_DELETED" });

    expect(postJobCreateMock).not.toHaveBeenCalled();
  });

  it("throws NO_CONNECTIONS and never creates a PostJob when the workspace has no social connections", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem());
    findManyConnectionsMock.mockResolvedValue([]);

    await expect(
      createPostJobForExistingMedia({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        baseCaption: "hello",
      }),
    ).rejects.toThrow("NO_CONNECTIONS");

    expect(postJobCreateMock).not.toHaveBeenCalled();
  });

  // Team Workspaces (Task 5) — the in-transaction row-locked re-check must
  // read the SAME field the pre-check uses (workspaceId), not the retired
  // userId, or a regression here would silently re-open the uploader-only
  // guard under concurrent load.
  it("re-checks the row-locked media item by workspaceId (not userId)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem());
    findManyConnectionsMock.mockResolvedValue([makeConnection()]);

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    // First call is the pre-transaction existence check; second is the
    // in-transaction lock re-check inside `$transaction`.
    expect(findUniqueMock).toHaveBeenCalledTimes(2);
    const lockedCall = findUniqueMock.mock.calls[1][0] as {
      select: Record<string, boolean>;
    };
    // R19 publishing L5: no metadata, since a reuse no longer writes a location onto the item.
    expect(lockedCall.select).toEqual({ workspaceId: true, deletedAt: true });
  });

  it("creates a PostJob + one PostJobResult per connection, referencing the existing mediaItemId", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem());
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-x", platform: "x" }),
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    expect(result).toEqual({
      postJobId: "job-1",
      mediaItemId: "media-1",
      resultIds: ["result-x", "result-youtube"],
    });

    // G1: dead connections too; their platforms get a failed row.
    expect(findManyConnectionsMock).toHaveBeenCalledWith({
      where: { workspaceId: "workspace-1" },
    });

    // Skips MediaItem creation entirely — no `prisma.mediaItem.create` mock
    // even exists here, so any call to it would throw "not a function".
    // Roadmap Phase 5: the create data now comes from buildPostJobCreateData;
    // for the default (immediate) intent scheduledFor stays null. 2026-11-01
    // audit: the caption typed for THIS post is snapshotted on the job (a
    // reuse never rewrites the shared MediaItem's "Original caption").
    expect(postJobCreateMock).toHaveBeenCalledWith({
      data: {
        userId: "user-1",
        mediaItemId: "media-1",
        status: "in_progress",
        scheduledFor: null,
        baseCaption: "hello",
        // Team Workspaces (Task 5) — the caller's explicit workspaceId param.
        workspaceId: "workspace-1",
      },
    });
    expect(postJobResultCreateMock).toHaveBeenCalledTimes(2);
  });

  it("stamps lastUsedAt = now on the existing row and does NOT touch metadata", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem());
    findManyConnectionsMock.mockResolvedValue([makeConnection()]);

    const before = Date.now();
    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });
    const after = Date.now();

    expect(mediaItemUpdateMock).toHaveBeenCalledTimes(1);
    const call = mediaItemUpdateMock.mock.calls[0][0] as {
      where: { id: string };
      data: { lastUsedAt: Date; metadata?: unknown };
    };
    expect(call.where).toEqual({ id: "media-1" });
    expect(call.data.lastUsedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.data.lastUsedAt.getTime()).toBeLessThanOrEqual(after);
    expect(call.data).not.toHaveProperty("metadata");
  });

  it("passes the mediaItemId (not a new id) through as both the lookup key and the returned mediaItemId", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ id: "media-999" }));
    findManyConnectionsMock.mockResolvedValue([makeConnection()]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-999",
      baseCaption: "hello",
    });

    expect(findUniqueMock).toHaveBeenCalledWith({ where: { id: "media-999" } });
    expect(result.mediaItemId).toBe("media-999");
  });
});

describe("createPostJobForExistingMedia (Task 7 — per-post platform targeting)", () => {
  // Same trio as the createPostJobOnly targeting block above, against the
  // reuse path (Task 7 review fix: posting.ts's `targeted` filter +
  // NO_CONNECTIONS throw + result creation exist independently in BOTH create
  // helpers, so both need coverage). Mirrors the reuse-path mock conventions
  // of the createPostJobForExistingMedia block above (mediaItem findUnique
  // feeds both the pre-check and the in-transaction locked re-check; the
  // $transaction mock at the top of this file replays the callback against
  // the same mocked client, with $executeRaw as a plain vi.fn()).
  beforeEach(() => {
    findUniqueMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();

    findUniqueMock.mockResolvedValue(makeMediaItem());
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  it("targetPlatforms narrows the reuse fan-out to only the matching connection", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
      makeConnection({ id: "conn-tt", platform: "tiktok" }),
    ]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      targetPlatforms: ["youtube"],
    });

    expect(postJobResultCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobResultCreateMock).toHaveBeenCalledWith({
      data: {
        postJobId: "job-1",
        // 2026-11-01 scale audit (db M5): the denormalized workspace, so
        // publish-health reads a workspace-scoped index instead of joining PostJob.
        workspaceId: "workspace-1",
        platform: "youtube",
        socialConnectionId: "conn-yt",
        status: "pending",
      },
    });
    expect(result.resultIds).toEqual(["result-youtube"]);
  });

  it("a chosen platform that is not connected gets a failed CONNECTION_GONE row (reuse path)", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      targetPlatforms: ["x"],
    });

    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data)).toEqual([
      expect.objectContaining({ platform: "x", socialConnectionId: null, status: "failed", errorCode: "CONNECTION_GONE" }),
    ]);
    expect(postJobCreateMock.mock.calls[0][0].data.status).toBe("failed");
  });

  it("throws NO_CONNECTIONS when the workspace has nothing connected at all (reuse path)", async () => {
    findManyConnectionsMock.mockResolvedValue([]);

    await expect(
      createPostJobForExistingMedia({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        baseCaption: "hello",
        targetPlatforms: ["x"],
      }),
    ).rejects.toThrow("NO_CONNECTIONS");

    // The throw happens before the transaction, so nothing was written: no
    // job row, no result rows, and the media item wasn't touched either.
    expect(postJobCreateMock).not.toHaveBeenCalled();
    expect(postJobResultCreateMock).not.toHaveBeenCalled();
    expect(mediaItemUpdateMock).not.toHaveBeenCalled();
  });

  it("targetPlatforms undefined creates a result for every connection (legacy reuse behavior preserved)", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-x", platform: "x" }),
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    expect(postJobResultCreateMock).toHaveBeenCalledTimes(2);
    expect(result.resultIds).toEqual(["result-x", "result-youtube"]);
    // Every result of the fan-out carries the workspace, not just the first.
    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data.workspaceId)).toEqual([
      "workspace-1",
      "workspace-1",
    ]);
  });
});

describe("buildPublishMetadataSnapshot (review B1)", () => {
  const yt = { privacyStatus: "private" } as const;
  const tt = { privacyLevel: "SELF_ONLY", disableComment: false, disableDuet: false, disableStitch: false };

  it("returns undefined when neither platform has metadata", () => {
    expect(buildPublishMetadataSnapshot(undefined, undefined)).toBeUndefined();
  });

  it("includes only the platforms that have metadata", () => {
    expect(buildPublishMetadataSnapshot(undefined, yt)).toEqual({ youtube: yt });
    expect(buildPublishMetadataSnapshot(tt, undefined)).toEqual({ tiktok: tt });
    expect(buildPublishMetadataSnapshot(tt, yt)).toEqual({ tiktok: tt, youtube: yt });
  });

  // Task 7 — third positional param: chosen subset of platforms to publish to.
  it("returns undefined when all three args are absent/empty", () => {
    expect(buildPublishMetadataSnapshot(undefined, undefined, undefined)).toBeUndefined();
  });

  it("includes targetPlatforms alone when only it is provided", () => {
    expect(buildPublishMetadataSnapshot(undefined, undefined, ["x"])).toEqual({
      targetPlatforms: ["x"],
    });
  });

  // 2026-11-10 — fourth positional param: the Google post's options.
  it("includes the Google options under googleBusinessProfile", () => {
    const google = { postType: "update" as const };
    expect(buildPublishMetadataSnapshot(undefined, undefined, undefined, google)).toEqual({
      googleBusinessProfile: google,
    });
    expect(buildPublishMetadataSnapshot(undefined, yt, ["youtube"], google)).toEqual({
      youtube: yt,
      targetPlatforms: ["youtube"],
      googleBusinessProfile: google,
    });
  });

  // 2026-11-10 — fifth and sixth positional params: Instagram's and Facebook's placement.
  it("includes a Story placement under instagram / facebook", () => {
    const story = { placement: "story" as const };
    expect(buildPublishMetadataSnapshot(undefined, undefined, undefined, undefined, story)).toEqual({
      instagram: story,
    });
    expect(buildPublishMetadataSnapshot(undefined, undefined, ["facebook_page"], undefined, undefined, story)).toEqual({
      targetPlatforms: ["facebook_page"],
      facebook: story,
    });
  });

  it("includes targetPlatforms alongside tiktok metadata", () => {
    expect(buildPublishMetadataSnapshot(tt, undefined, ["tiktok", "x"])).toEqual({
      tiktok: tt,
      targetPlatforms: ["tiktok", "x"],
    });
  });
});

describe("buildPostJobCreateData (review B1 — persist deferred privacy)", () => {
  const yt = { privacyStatus: "private" } as const;

  it("persists publishMetadata for a scheduled job (and sets scheduledFor/baseCaption)", () => {
    const when = new Date("2030-01-01T00:00:00Z");
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent: "scheduled",
      scheduledFor: when, baseCaption: "hi", youtubeMetadata: yt,
    });
    expect(data.status).toBe("scheduled");
    expect(data.scheduledFor).toBe(when);
    expect(data.baseCaption).toBe("hi");
    expect(data.publishMetadata).toEqual({ youtube: yt });
  });

  it("persists publishMetadata for a draft job", () => {
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent: "draft",
      scheduledFor: null, baseCaption: "hi", youtubeMetadata: yt,
    });
    expect(data.status).toBe("draft");
    expect(data.publishMetadata).toEqual({ youtube: yt });
  });

  it("persists publishMetadata for an immediate job so retry can replay privacy", () => {
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent: "immediate",
      scheduledFor: null, baseCaption: "hi", youtubeMetadata: yt,
    });
    expect(data.status).toBe("in_progress");
    expect(data.publishMetadata).toEqual({ youtube: yt });
  });

  it("writes the auto-fill run id when given and nothing when not", () => {
    const base = { userId: "u", mediaItemId: "m", intent: "scheduled", scheduledFor: new Date(), baseCaption: "hi" } as const;
    expect(buildPostJobCreateData({ ...base, autoFillRunId: "run1" }).autoFillRunId).toBe("run1");
    expect("autoFillRunId" in buildPostJobCreateData(base)).toBe(false);
  });
});

// V1 (2026-11-14): a video's cover is stored on the job for every intent, so a
// scheduled post and a retry read it back from the row.
describe("buildPostJobCreateData - the video's cover", () => {
  const COVER_URL = "https://blob.example.com/cover.jpg";

  it.each(["immediate", "scheduled", "draft"] as const)("stores the cover on a %s job", (intent) => {
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent,
      scheduledFor: new Date("2030-01-01T00:00:00Z"), baseCaption: "hi",
      cover: { timeMs: 1500, imageUrl: COVER_URL },
    });
    expect(data.coverTimeMs).toBe(1500);
    expect(data.coverImageUrl).toBe(COVER_URL);
  });

  it("a post without a cover writes neither column (today's row)", () => {
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent: "immediate", scheduledFor: null, baseCaption: "hi",
    });
    expect(data).not.toHaveProperty("coverTimeMs");
    expect(data).not.toHaveProperty("coverImageUrl");
  });
});

// 2026-11-01 audit (Task 4 item 1): EVERY job snapshots its own caption, so a
// retry (and YouTube's title) use the text typed for THIS post — not the
// shared MediaItem's, which a reuse never rewrites. `scheduledFor` stays
// scheduled-only.
describe("buildPostJobCreateData — caption snapshot for every intent", () => {
  const overrides = { x: "X-only text" };

  it.each(["immediate", "scheduled", "draft"] as const)(
    "%s: snapshots baseCaption + perPlatformOverrides onto the job",
    (intent) => {
      const data = buildPostJobCreateData({
        userId: "u", mediaItemId: "m", intent,
        scheduledFor: new Date("2030-01-01T00:00:00Z"),
        baseCaption: "typed for this post", perPlatformOverrides: overrides,
      });
      expect(data.baseCaption).toBe("typed for this post");
      expect(data.perPlatformOverrides).toEqual(overrides);
    },
  );

  it("leaves perPlatformOverrides unset when the post has none", () => {
    const data = buildPostJobCreateData({
      userId: "u", mediaItemId: "m", intent: "immediate",
      scheduledFor: null, baseCaption: "hi", perPlatformOverrides: null,
    });
    expect(data.perPlatformOverrides).toBeUndefined();
  });

  it("keeps scheduledFor gated on the scheduled intent", () => {
    const when = new Date("2030-01-01T00:00:00Z");
    for (const intent of ["immediate", "draft"] as const) {
      const data = buildPostJobCreateData({
        userId: "u", mediaItemId: "m", intent, scheduledFor: when, baseCaption: "hi",
      });
      expect(data.scheduledFor).toBeNull();
    }
  });
});

describe("resolvePostCaptionSource — the job's snapshot as a unit, media item only for legacy jobs", () => {
  const media = { baseCaption: "Media caption", perPlatformOverrides: { x: "media X" } };

  it("uses the job's own caption and overrides when it has them", () => {
    expect(
      resolvePostCaptionSource(
        { baseCaption: "Job caption", perPlatformOverrides: { x: "job X" } },
        media,
      ),
    ).toEqual({ baseCaption: "Job caption", perPlatformOverrides: { x: "job X" } });
  });

  // Fix round 1 (review IMPORTANT #1): a job with its own caption snapshot
  // and null overrides means "no overrides" (never set, or cleared by PATCH)
  // — the shared media item's overrides from the first upload must NOT come
  // back.
  it("a job with a caption snapshot and null overrides uses NO overrides, even if the media item has some", () => {
    expect(
      resolvePostCaptionSource({ baseCaption: "Job caption", perPlatformOverrides: null }, media),
    ).toEqual({ baseCaption: "Job caption", perPlatformOverrides: null });
  });

  it("a legacy job with no snapshot (null caption) falls back to the media item's caption AND overrides", () => {
    expect(
      resolvePostCaptionSource({ baseCaption: null, perPlatformOverrides: null }, media),
    ).toEqual({ baseCaption: "Media caption", perPlatformOverrides: { x: "media X" } });
  });

  it("returns null overrides when neither has any", () => {
    expect(
      resolvePostCaptionSource(
        { baseCaption: "Job caption", perPlatformOverrides: null },
        { baseCaption: "Media caption", perPlatformOverrides: null },
      ),
    ).toEqual({ baseCaption: "Job caption", perPlatformOverrides: null });
  });
});

// 2026-11-01 audit (M1): an owner approves what will PUBLISH, so the per-platform
// texts shown to them come from the very same caption source the publish path
// uses (resolvePostCaptionSource), narrowed to the platforms that will post.
describe("resolvePlatformCaptions — the override texts the publish path will use (2026-11-01 audit, M1)", () => {
  const media = { baseCaption: "Media caption", perPlatformOverrides: { x: "media X" } };
  const job = (overrides: Record<string, unknown> = {}) => ({
    baseCaption: "Job caption",
    perPlatformOverrides: { linkedin: "Hidden text" },
    ...overrides,
  });

  it("returns the job's override texts", () => {
    expect(resolvePlatformCaptions(job(), media)).toEqual({ linkedin: "Hidden text" });
  });

  it("is null when the job has no overrides (null or an empty object)", () => {
    expect(resolvePlatformCaptions(job({ perPlatformOverrides: null }), media)).toBeNull();
    expect(resolvePlatformCaptions(job({ perPlatformOverrides: {} }), media)).toBeNull();
  });

  it("never resurrects the media item's overrides for a job with its own caption snapshot", () => {
    // Same snapshot-as-a-unit rule as resolvePostCaptionSource: null = none.
    expect(resolvePlatformCaptions(job({ perPlatformOverrides: null }), media)).toBeNull();
  });

  it("a legacy job with no snapshot (null caption) takes the media item's overrides", () => {
    expect(
      resolvePlatformCaptions({ baseCaption: null, perPlatformOverrides: null }, media),
    ).toEqual({ x: "media X" });
  });

  it("tolerates a missing media item row", () => {
    expect(resolvePlatformCaptions(job(), null)).toEqual({ linkedin: "Hidden text" });
    expect(
      resolvePlatformCaptions({ baseCaption: null, perPlatformOverrides: null }, undefined),
    ).toBeNull();
  });

  it("drops empty texts (the publisher falls back to the base caption for them)", () => {
    expect(
      resolvePlatformCaptions(job({ perPlatformOverrides: { linkedin: "", x: "Kept" } }), media),
    ).toEqual({ x: "Kept" });
    expect(
      resolvePlatformCaptions(job({ perPlatformOverrides: { linkedin: "" } }), media),
    ).toBeNull();
  });

  it("ignores keys that are not platforms (the publisher never reads them)", () => {
    expect(
      resolvePlatformCaptions(
        job({ perPlatformOverrides: { myspace: "Inert", linkedin: "Hidden text" } }),
        media,
      ),
    ).toEqual({ linkedin: "Hidden text" });
  });

  describe("target platforms", () => {
    const overrides = { linkedin: "LinkedIn text", x: "X text", youtube: "YouTube text" };

    it("keeps only the platforms in the job's publishMetadata.targetPlatforms", () => {
      expect(
        resolvePlatformCaptions(
          job({
            perPlatformOverrides: overrides,
            publishMetadata: { targetPlatforms: ["x", "youtube"] },
          }),
          media,
        ),
      ).toEqual({ x: "X text", youtube: "YouTube text" });
    });

    it("is null when no override belongs to a targeted platform", () => {
      expect(
        resolvePlatformCaptions(
          job({
            perPlatformOverrides: { linkedin: "LinkedIn text" },
            publishMetadata: { targetPlatforms: ["x"] },
          }),
          media,
        ),
      ).toBeNull();
    });

    it("uses the platforms of the job's results once they exist (what actually publishes / retries)", () => {
      expect(
        resolvePlatformCaptions(
          job({
            perPlatformOverrides: overrides,
            // The snapshot named three platforms, but only two results exist.
            publishMetadata: { targetPlatforms: ["linkedin", "x", "youtube"] },
            results: [{ platform: "x" }, { platform: "youtube" }],
          }),
          media,
        ),
      ).toEqual({ x: "X text", youtube: "YouTube text" });
    });

    it("treats an empty targetPlatforms and no results as 'all connections' - every override key shows", () => {
      expect(
        resolvePlatformCaptions(
          job({ perPlatformOverrides: overrides, publishMetadata: { targetPlatforms: [] }, results: [] }),
          media,
        ),
      ).toEqual(overrides);
      expect(
        resolvePlatformCaptions(job({ perPlatformOverrides: overrides, publishMetadata: null }), media),
      ).toEqual(overrides);
    });
  });
});

// 2026-11-01 audit (Task 9) - media compatibility + the TikTok privacy rule at
// the create-helper level. The stored mimeType of the media is the source of
// truth for the reuse path; the blobUrl path uses the validated upload mimeType.
describe("createPostJobOnly - media compatibility + TikTok privacy (2026-11-01 audit)", () => {
  const imageMedia = {
    storageLocation: "https://example.public.blob.vercel-storage.com/foo.jpg",
    originalFilename: "foo.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 1024,
  };
  const videoMedia = { ...imageMedia, originalFilename: "foo.mp4", mimeType: "video/mp4" };

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();

    mediaItemCreateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  function expectNothingCreated() {
    expect(mediaItemCreateMock).not.toHaveBeenCalled();
    expect(postJobCreateMock).not.toHaveBeenCalled();
    expect(postJobResultCreateMock).not.toHaveBeenCalled();
  }

  it("rejects an explicit list naming a platform that can't publish the media, creating nothing", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
      makeConnection({ id: "conn-x", platform: "x" }),
    ]);

    const error = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: imageMedia,
      baseCaption: "hello",
      targetPlatforms: ["youtube", "x"],
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PostTargetingError);
    expect((error as PostTargetingError).code).toBe("PLATFORM_MEDIA_MISMATCH");
    expect((error as PostTargetingError).platforms).toEqual(["youtube"]);
    expectNothingCreated();
  });

  it("rejects an explicit incompatible list for a SCHEDULED post too (intent doesn't matter)", async () => {
    const error = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: imageMedia,
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date(Date.now() + 3_600_000),
      targetPlatforms: ["tiktok"],
    }).catch((e: unknown) => e);

    expect((error as PostTargetingError).code).toBe("PLATFORM_MEDIA_MISMATCH");
    expect(findManyConnectionsMock).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it("skips incompatible connected platforms (no result rows) when no explicit list was sent", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
      makeConnection({ id: "conn-x", platform: "x" }),
      makeConnection({ id: "conn-fb", platform: "facebook_page" }),
      makeConnection({ id: "conn-tt", platform: "tiktok" }),
    ]);

    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: imageMedia,
      baseCaption: "hello",
    });

    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data.platform)).toEqual([
      "x",
      "facebook_page",
    ]);
    expect(result.resultIds).toEqual(["result-x", "result-facebook_page"]);
  });

  it("throws NO_COMPATIBLE_PLATFORMS (not NO_CONNECTIONS) when connections exist but none can publish the media", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    const error = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: imageMedia,
      baseCaption: "hello",
    }).catch((e: unknown) => e);

    expect((error as PostTargetingError).code).toBe("NO_COMPATIBLE_PLATFORMS");
    expectNothingCreated();
  });

  it("requires a TikTok privacy level whenever TikTok is an explicit target - immediate, scheduled and draft", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-tt", platform: "tiktok" })]);

    for (const intent of ["immediate", "scheduled", "draft"] as const) {
      const error = await createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media: videoMedia,
        baseCaption: "hello",
        intent,
        scheduledFor: intent === "scheduled" ? new Date(Date.now() + 3_600_000) : null,
        targetPlatforms: ["tiktok"],
        tiktokMetadata: {
          privacyLevel: "",
          disableComment: true,
          disableDuet: true,
          disableStitch: true,
        },
      }).catch((e: unknown) => e);

      expect((error as PostTargetingError).code, intent).toBe("TIKTOK_PRIVACY_REQUIRED");
    }
    expectNothingCreated();
  });

  it("accepts a deferred TikTok post that carries a privacy level", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: videoMedia,
      baseCaption: "hello",
      intent: "draft",
      targetPlatforms: ["tiktok"],
      tiktokMetadata: {
        privacyLevel: "SELF_ONLY",
        disableComment: true,
        disableDuet: true,
        disableStitch: true,
      },
    });

    expect(postJobCreateMock).toHaveBeenCalledTimes(1);
  });

  it("requires a TikTok privacy level for an immediate post that implicitly targets a connected TikTok", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-tt", platform: "tiktok" })]);

    const error = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: videoMedia,
      baseCaption: "hello",
    }).catch((e: unknown) => e);

    expect((error as PostTargetingError).code).toBe("TIKTOK_PRIVACY_REQUIRED");
    expectNothingCreated();
  });
});

describe("createPostJobForExistingMedia - media compatibility uses the stored mimeType (2026-11-01 audit)", () => {
  beforeEach(() => {
    findUniqueMock.mockReset();
    mediaItemUpdateMock.mockReset();
    executeRawMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();

    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  it("sends a stored VIDEO to an explicit Facebook Page target (Facebook takes videos since 2026-11-08)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "video/mp4" }));
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-fb", platform: "facebook_page" }),
      makeConnection({ id: "conn-x", platform: "x" }),
    ]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      targetPlatforms: ["facebook_page", "x"],
    });

    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data.platform)).toEqual([
      "facebook_page",
      "x",
    ]);
    expect(result.resultIds).toEqual(["result-facebook_page", "result-x"]);
  });

  it("rejects an explicit list the stored IMAGE can't go to (YouTube is video-only)", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "image/png" }));

    const error = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      intent: "draft",
      targetPlatforms: ["youtube"],
    }).catch((e: unknown) => e);

    expect((error as PostTargetingError).code).toBe("PLATFORM_MEDIA_MISMATCH");
    expect(postJobCreateMock).not.toHaveBeenCalled();
  });

  it("skips incompatible connected platforms (no result rows) when no explicit list was sent", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "image/png" }));
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-yt", platform: "youtube" }),
      makeConnection({ id: "conn-fb", platform: "facebook_page" }),
      makeConnection({ id: "conn-x", platform: "x" }),
    ]);

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data.platform)).toEqual([
      "facebook_page",
      "x",
    ]);
    expect(result.resultIds).toEqual(["result-facebook_page", "result-x"]);
  });

  it("requires a TikTok privacy level whenever TikTok is an explicit target", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "video/mp4" }));

    const error = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      intent: "draft",
      targetPlatforms: ["tiktok"],
    }).catch((e: unknown) => e);

    expect((error as PostTargetingError).code).toBe("TIKTOK_PRIVACY_REQUIRED");
    expect(postJobCreateMock).not.toHaveBeenCalled();
  });
});

// 2026-11-01 scale audit (jobs H6 + H1): a publish event carries a STABLE id so
// Inngest drops a duplicate send, plus the `immediate` flag its priority reads.
describe("buildPublishEvent", () => {
  const data = {
    postJobId: "job-1",
    userId: "user-1",
    workspaceId: "ws-1",
    mediaItemId: "media-1",
    baseCaption: "hello",
    perPlatformOverrides: null,
  };

  it("derives the event id from the job, so a re-send of the same job is a duplicate", () => {
    const event = buildPublishEvent(data, { immediate: false });

    expect(event.id).toBe("publish-job-1");
    expect(event.name).toBe("post/publish.requested");
    expect(buildPublishEvent(data, { immediate: true }).id).toBe(event.id);
  });

  it("stamps the immediate flag onto the data and keeps every other field", () => {
    expect(buildPublishEvent(data, { immediate: false }).data).toEqual({ ...data, immediate: false });
    expect(buildPublishEvent(data, { immediate: true }).data).toEqual({ ...data, immediate: true });
  });

  it("passes extra fields through unchanged", () => {
    const event = buildPublishEvent({ ...data, extra: "kept" }, { immediate: true });

    expect(event.data.extra).toBe("kept");
  });

  it("does not mutate its input", () => {
    const input = { ...data };
    buildPublishEvent(input, { immediate: true });

    expect(input).toEqual(data);
    expect(input).not.toHaveProperty("immediate");
  });
});

describe("buildRetryEvent", () => {
  const data = {
    postJobId: "job-1",
    userId: "user-1",
    workspaceId: "ws-1",
    platforms: ["x", "tiktok"] as Platform[],
  };

  it("makes the event id unique per request, so a second retry within 24 h is not deduplicated", () => {
    expect(buildRetryEvent(data, "abc").id).toBe("retry-job-1-abc");
    expect(buildRetryEvent(data, "def").id).toBe("retry-job-1-def");
  });

  it("carries the data as given", () => {
    const event = buildRetryEvent(data, "abc");

    expect(event.name).toBe("post/retry.requested");
    expect(event.data).toEqual(data);
  });
});

describe("createPostJobOnly - several photos (07a)", () => {
  const photo = (n: number) => ({
    storageLocation: `https://example.public.blob.vercel-storage.com/p${n}.jpg`,
    originalFilename: `p${n}.jpg`,
    mimeType: "image/jpeg",
    sizeBytes: 100 + n,
  });

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    postJobMediaCreateManyMock.mockReset();

    let created = 0;
    mediaItemCreateMock.mockImplementation(() => {
      created += 1;
      return Promise.resolve(makeMediaItem({ id: `media-${created}`, mimeType: "image/jpeg" }));
    });
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobMediaCreateManyMock.mockResolvedValue({ count: 3 });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-x", platform: "x" })]);
  });

  it("a single photo writes one MediaItem, the job, and no PostJobMedia rows", async () => {
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      baseCaption: "hello",
    });

    expect(mediaItemCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobMediaCreateManyMock).not.toHaveBeenCalled();
    expect(postJobCreateMock.mock.calls[0][0].data.mediaItemId).toBe("media-1");
    expect(result.mediaItemId).toBe("media-1");
  });

  it("three photos write three MediaItems and three ordered PostJobMedia rows, the job pointing at the first", async () => {
    const before = Date.now();
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [photo(2), photo(3)],
      baseCaption: "hello",
    });

    expect(mediaItemCreateMock).toHaveBeenCalledTimes(3);
    const created = mediaItemCreateMock.mock.calls.map(
      (c) => (c[0] as { data: Record<string, unknown> }).data,
    );
    expect(created.map((d) => d.storageLocation)).toEqual([
      photo(1).storageLocation,
      photo(2).storageLocation,
      photo(3).storageLocation,
    ]);
    // Each photo is its own library item in the workspace, stamped as used now.
    for (const data of created) {
      expect(data).toMatchObject({
        userId: "user-1",
        workspaceId: "workspace-1",
        mimeType: "image/jpeg",
        baseCaption: "hello",
      });
      // R21 publishing-flow L2: no location is written onto the item.
      expect(data.metadata).toBeUndefined();
      expect((data.lastUsedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    }

    expect(postJobCreateMock.mock.calls[0][0].data.mediaItemId).toBe("media-1");
    expect(postJobMediaCreateManyMock).toHaveBeenCalledWith({
      data: [
        { postJobId: "job-1", mediaItemId: "media-1", position: 0 },
        { postJobId: "job-1", mediaItemId: "media-2", position: 1 },
        { postJobId: "job-1", mediaItemId: "media-3", position: 2 },
      ],
    });
    expect(result).toEqual({ postJobId: "job-1", mediaItemId: "media-1", resultIds: ["result-x"] });
  });

  it("a post with several photos snapshots its Google options on the job (2026-11-10)", async () => {
    const googleMetadata = { postType: "update" as const, button: { type: "CALL" as const } };

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [photo(2), photo(3)],
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T00:00:00Z"),
      googleMetadata,
    });

    expect(postJobCreateMock.mock.calls[0][0].data.publishMetadata).toEqual({
      googleBusinessProfile: googleMetadata,
    });
  });

  it("an empty extraMedia list is a single-photo post", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [],
      baseCaption: "hello",
    });

    expect(mediaItemCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobMediaCreateManyMock).not.toHaveBeenCalled();
  });

  // R21 platform-clients M1: every photo a platform receives decides, not the first alone.
  it("a WebP after the first photo: LinkedIn is refused when chosen and skipped when not", async () => {
    const webp = { ...photo(2), mimeType: "image/webp" };
    await expect(
      createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media: photo(1),
        extraMedia: [webp],
        baseCaption: "hello",
        targetPlatforms: ["linkedin"],
      }),
    ).rejects.toMatchObject({ code: "PLATFORM_MEDIA_MISMATCH", platforms: ["linkedin"] });

    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-li", platform: "linkedin" }),
      makeConnection({ id: "conn-x", platform: "x" }),
    ]);
    postJobResultCreateMock.mockClear();
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [webp],
      baseCaption: "hello",
    });
    const platforms = postJobResultCreateMock.mock.calls.map(
      (c) => (c[0] as { data: { platform: string } }).data.platform,
    );
    expect(platforms).toEqual(["x"]);
  });

  it("a scheduled multi-photo post writes its rows and no results", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [photo(2)],
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: new Date("2030-01-01T00:00:00Z"),
    });

    expect(postJobMediaCreateManyMock).toHaveBeenCalledTimes(1);
    expect(postJobResultCreateMock).not.toHaveBeenCalled();
    expect(postJobCreateMock.mock.calls[0][0].data.status).toBe("scheduled");
  });
});

// 07d fix round 1: the description is written with the media row, inside the
// transaction that creates the post.
describe("createPostJobOnly / createPostJobForExistingMedia - alt text (07d)", () => {
  const photo = (n: number, altText?: string) => ({
    storageLocation: `https://example.public.blob.vercel-storage.com/p${n}.jpg`,
    originalFilename: `p${n}.jpg`,
    mimeType: "image/jpeg",
    sizeBytes: 100 + n,
    ...(altText !== undefined ? { altText } : {}),
  });
  const createdData = () =>
    mediaItemCreateMock.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    postJobMediaCreateManyMock.mockReset();
    let created = 0;
    mediaItemCreateMock.mockImplementation(() => {
      created += 1;
      return Promise.resolve(makeMediaItem({ id: `media-${created}`, mimeType: "image/jpeg" }));
    });
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
    postJobCreateMock.mockResolvedValue({ id: "job-1" });
    postJobMediaCreateManyMock.mockResolvedValue({ count: 3 });
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-x", platform: "x" })]);
  });

  it("writes each photo's description on its own new row", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1, "First."),
      extraMedia: [photo(2), photo(3, "Third.")],
      baseCaption: "hello",
    });

    expect(createdData().map((d) => d.altText)).toEqual(["First.", undefined, "Third."]);
    expect("altText" in createdData()[1]).toBe(false);
  });

  it("a post without descriptions creates exactly today's rows (no altText key)", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      extraMedia: [photo(2)],
      baseCaption: "hello",
    });

    expect(createdData().every((d) => !("altText" in d))).toBe(true);
    expect(Object.keys(createdData()[0]).sort()).toEqual(
      [
        "baseCaption",
        "lastUsedAt",
        "mimeType",
        "originalFilename",
        "perPlatformOverrides",
        "sizeBytes",
        "storageLocation",
        "userId",
        "workspaceId",
      ].sort(),
    );
  });

  it("reuse: a sent description replaces the photo's stored one, in the same update", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "image/jpeg" }));

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      altText: "A new one.",
    });

    expect(mediaItemUpdateMock).toHaveBeenCalledTimes(1);
    expect(mediaItemUpdateMock.mock.calls[0][0]).toEqual({
      where: { id: "media-1" },
      data: { lastUsedAt: expect.any(Date), altText: "A new one." },
    });
  });

  it("reuse without a description leaves the stored one: exactly today's update", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "image/jpeg" }));

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
    });

    expect(mediaItemUpdateMock.mock.calls[0][0].data).toEqual({ lastUsedAt: expect.any(Date) });
  });

  it("reuse of a video ignores a description", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "video/mp4" }));

    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      altText: "A clip.",
    });

    expect(mediaItemUpdateMock.mock.calls[0][0].data).not.toHaveProperty("altText");
  });

  it("reuse of another workspace's photo writes nothing", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "someone-elses", mimeType: "image/jpeg" }));

    await expect(
      createPostJobForExistingMedia({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        baseCaption: "hello",
        altText: "Mine now.",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mediaItemUpdateMock).not.toHaveBeenCalled();
  });
});

describe("createPostJobOnly / createPostJobForExistingMedia - a series (repeat)", () => {
  const photo = (n: number) => ({
    storageLocation: `https://example.public.blob.vercel-storage.com/p${n}.jpg`,
    originalFilename: `p${n}.jpg`,
    mimeType: "image/jpeg",
    sizeBytes: 100 + n,
  });
  const times = [
    new Date("2026-11-12T09:00:00.000Z"),
    new Date("2026-11-19T09:00:00.000Z"),
    new Date("2026-11-26T09:00:00.000Z"),
  ];

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    postJobMediaCreateManyMock.mockReset();
    executeRawMock.mockReset();

    let media = 0;
    mediaItemCreateMock.mockImplementation((args: { data: { altText?: string } }) => {
      media += 1;
      return Promise.resolve(makeMediaItem({ id: `media-${media}`, mimeType: "image/jpeg", ...args.data }));
    });
    let jobs = 0;
    postJobCreateMock.mockImplementation(() => {
      jobs += 1;
      return Promise.resolve({ id: `job-${jobs}` });
    });
    postJobMediaCreateManyMock.mockResolvedValue({ count: 2 });
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
  });

  it("writes the files and their descriptions once and one scheduled job per time, all with the series id", async () => {
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: { ...photo(1), altText: "A wave." },
      extraMedia: [photo(2)],
      baseCaption: "Book your lesson",
      perPlatformOverrides: { x: "Book now" },
      intent: "scheduled",
      scheduledFor: times[0],
      targetPlatforms: ["x", "instagram"],
      series: { seriesId: "series-1", times },
    });

    expect(mediaItemCreateMock).toHaveBeenCalledTimes(2);
    expect(mediaItemCreateMock.mock.calls[0][0].data.altText).toBe("A wave.");
    expect(postJobCreateMock).toHaveBeenCalledTimes(3);
    const jobs = postJobCreateMock.mock.calls.map((c) => c[0].data);
    jobs.forEach((data, i) => {
      expect(data).toMatchObject({
        userId: "user-1",
        workspaceId: "workspace-1",
        mediaItemId: "media-1",
        status: "scheduled",
        scheduledFor: times[i],
        baseCaption: "Book your lesson",
        perPlatformOverrides: { x: "Book now" },
        publishMetadata: { targetPlatforms: ["x", "instagram"] },
        seriesId: "series-1",
      });
      expect(data).not.toHaveProperty("submittedForApprovalAt");
    });
    // Every post of the series shows both photos, in order.
    expect(postJobMediaCreateManyMock.mock.calls.map((c) => c[0].data)).toEqual(
      ["job-1", "job-2", "job-3"].map((postJobId) => [
        { postJobId, mediaItemId: "media-1", position: 0 },
        { postJobId, mediaItemId: "media-2", position: 1 },
      ]),
    );
    expect(postJobResultCreateMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      postJobId: "job-1",
      postJobIds: ["job-1", "job-2", "job-3"],
      mediaItemId: "media-1",
      resultIds: [],
    });
  });

  it("a series held for approval: every job is a submitted draft that keeps its own time", async () => {
    const submittedAt = new Date("2026-11-10T12:00:00.000Z");
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      baseCaption: "hi",
      intent: "draft",
      scheduledFor: times[0],
      series: { seriesId: "series-1", times, submittedForApprovalAt: submittedAt },
    });

    const jobs = postJobCreateMock.mock.calls.map((c) => c[0].data);
    expect(jobs).toHaveLength(3);
    jobs.forEach((data, i) => {
      expect(data).toMatchObject({
        status: "draft",
        scheduledFor: times[i],
        submittedForApprovalAt: submittedAt,
        seriesId: "series-1",
      });
    });
  });

  it("a post without a series writes no series id", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo(1),
      baseCaption: "hi",
      intent: "scheduled",
      scheduledFor: times[0],
    });

    expect(postJobCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobCreateMock.mock.calls[0][0].data).not.toHaveProperty("seriesId");
  });

  it("reuse: one lock and one media update, then one job per time", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "image/jpeg" }));

    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hi",
      intent: "scheduled",
      scheduledFor: times[0],
      series: { seriesId: "series-1", times },
    });

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(mediaItemUpdateMock).toHaveBeenCalledTimes(1);
    expect(postJobCreateMock.mock.calls.map((c) => [c[0].data.scheduledFor, c[0].data.seriesId])).toEqual(
      times.map((time) => [time, "series-1"]),
    );
    expect(result.postJobIds).toEqual(["job-1", "job-2", "job-3"]);
  });
});

describe("createPostJobOnly - a post without a file (text only)", () => {
  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    postJobMediaCreateManyMock.mockReset();

    let n = 0;
    postJobCreateMock.mockImplementation(() => Promise.resolve({ id: `job-${++n}` }));
    postJobResultCreateMock.mockImplementation((args: { data: { platform: string } }) =>
      Promise.resolve({ id: `result-${args.data.platform}` }),
    );
  });

  it("creates the job with no MediaItem, a null mediaItemId and the text snapshot", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-x", platform: "x" })]);

    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: null,
      baseCaption: "Lessons cancelled today",
      targetPlatforms: ["x"],
    });

    expect(mediaItemCreateMock).not.toHaveBeenCalled();
    expect(postJobMediaCreateManyMock).not.toHaveBeenCalled();
    expect(postJobCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        mediaItemId: null,
        baseCaption: "Lessons cancelled today",
        status: "in_progress",
        workspaceId: "workspace-1",
      }),
    });
    expect(result).toEqual({ postJobId: "job-1", mediaItemId: null, resultIds: ["result-x"] });
  });

  it("with no platform list fans out only to the connections that take text alone", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "conn-ig", platform: "instagram" }),
      makeConnection({ id: "conn-li", platform: "linkedin" }),
      makeConnection({ id: "conn-yt", platform: "youtube" }),
    ]);

    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: null,
      baseCaption: "hi",
    });

    expect(result.resultIds).toEqual(["result-linkedin"]);
  });

  it("refuses an explicit platform that needs a file before writing anything", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "conn-ig", platform: "instagram" })]);

    await expect(
      createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media: null,
        baseCaption: "hi",
        intent: "scheduled",
        scheduledFor: new Date("2030-01-01T00:00:00Z"),
        targetPlatforms: ["instagram"],
      }),
    ).rejects.toThrow("Instagram needs a photo or video.");
    expect(postJobCreateMock).not.toHaveBeenCalled();
  });

  it("a series of text posts creates one job per time, each with no file", async () => {
    const times = [new Date("2030-01-01T09:00:00Z"), new Date("2030-01-08T09:00:00Z")];
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: null,
      baseCaption: "Weekly update",
      intent: "scheduled",
      scheduledFor: times[0],
      targetPlatforms: ["facebook_page"],
      series: { seriesId: "series-1", times },
    });

    expect(mediaItemCreateMock).not.toHaveBeenCalled();
    expect(postJobCreateMock).toHaveBeenCalledTimes(2);
    for (const call of postJobCreateMock.mock.calls) {
      expect(call[0].data).toMatchObject({ mediaItemId: null, seriesId: "series-1" });
    }
    expect(result).toEqual({ postJobId: "job-1", postJobIds: ["job-1", "job-2"], mediaItemId: null, resultIds: [] });
  });

  it("resolvePostCaptionSource reads a text post's own snapshot without any media row", () => {
    expect(resolvePostCaptionSource({ baseCaption: "Text", perPlatformOverrides: { x: "X text" } }, null)).toEqual({
      baseCaption: "Text",
      perPlatformOverrides: { x: "X text" },
    });
  });
});

// Q1 (2026-11-14): "Feed and Story" asks the helper for a second job, a Story,
// written in the same transaction as the main job.
describe("createPostJobOnly / createPostJobForExistingMedia - a Story job beside the post (Feed and Story)", () => {
  const photo = {
    storageLocation: "https://example.public.blob.vercel-storage.com/p1.jpg",
    originalFilename: "p1.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 101,
    altText: "A wave.",
  };
  const cover = { timeMs: 1200 } as const;
  const STORY = { placement: "story" } as const;

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    postJobMediaCreateManyMock.mockReset();
    executeRawMock.mockReset();

    mediaItemCreateMock.mockImplementation((args: { data: object }) =>
      Promise.resolve(makeMediaItem({ id: "media-1", mimeType: "image/jpeg", ...args.data })),
    );
    let jobs = 0;
    postJobCreateMock.mockImplementation(() => {
      jobs += 1;
      return Promise.resolve({ id: `job-${jobs}` });
    });
    let results = 0;
    postJobResultCreateMock.mockImplementation((args: { data: { postJobId: string; platform: string } }) => {
      results += 1;
      return Promise.resolve({ id: `r-${results}`, ...args.data });
    });
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
  });

  it("scheduled upload: one file, a feed job for every platform and a Story job for the chosen one", async () => {
    const when = new Date("2026-12-01T10:00:00.000Z");
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "Book your lesson",
      perPlatformOverrides: { x: "Book now" },
      intent: "scheduled",
      scheduledFor: when,
      targetPlatforms: ["instagram", "x"],
      cover,
      story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
    });

    // The file is written once; both jobs point at it.
    expect(mediaItemCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobCreateMock).toHaveBeenCalledTimes(2);
    const [main, story] = postJobCreateMock.mock.calls.map((c) => c[0].data);
    expect(main).toMatchObject({
      mediaItemId: "media-1",
      status: "scheduled",
      scheduledFor: when,
      publishMetadata: { targetPlatforms: ["instagram", "x"] },
    });
    expect(main.publishMetadata).not.toHaveProperty("instagram");
    expect(story).toMatchObject({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      status: "scheduled",
      scheduledFor: when,
      baseCaption: "Book your lesson",
      perPlatformOverrides: { x: "Book now" },
      publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } },
      coverTimeMs: 1200,
      // F6: the Story job names its feed job, so the two act as one for the client.
      storyOfPostJobId: "job-1",
    });
    expect(main).not.toHaveProperty("storyOfPostJobId");
    expect(result).toEqual({ postJobId: "job-1", storyPostJobId: "job-2", mediaItemId: "media-1", resultIds: [] });
  });

  it("immediate upload: the Story job gets results only for its own platforms", async () => {
    findManyConnectionsMock.mockResolvedValue([
      makeConnection({ id: "c-ig", platform: "instagram" }),
      makeConnection({ id: "c-fb", platform: "facebook_page" }),
      makeConnection({ id: "c-x", platform: "x" }),
    ]);
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "hi",
      targetPlatforms: ["instagram", "facebook_page", "x"],
      story: {
        targetPlatforms: ["instagram", "facebook_page"],
        instagramMetadata: STORY,
        facebookMetadata: STORY,
      },
    });

    const results = postJobResultCreateMock.mock.calls.map((c) => [c[0].data.postJobId, c[0].data.socialConnectionId]);
    expect(results).toEqual([
      ["job-1", "c-ig"],
      ["job-1", "c-fb"],
      ["job-1", "c-x"],
      ["job-2", "c-ig"],
      ["job-2", "c-fb"],
    ]);
    expect(postJobCreateMock.mock.calls[1][0].data).toMatchObject({
      status: "in_progress",
      publishMetadata: {
        targetPlatforms: ["instagram", "facebook_page"],
        instagram: { placement: "story" },
        facebook: { placement: "story" },
      },
    });
    expect(result.storyPostJobId).toBe("job-2");
    expect(result.resultIds).toEqual(["r-1", "r-2", "r-3"]);
  });

  // G1 (R2 H1): the Story job is written with a failed row, never skipped.
  it("immediate: a Story whose platform is not connected gets its job with a CONNECTION_GONE row", async () => {
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "c-x", platform: "x" })]);
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "hi",
      story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
    });

    expect(postJobCreateMock).toHaveBeenCalledTimes(2);
    expect(postJobCreateMock.mock.calls[1][0].data.status).toBe("failed");
    expect(postJobResultCreateMock.mock.calls.map(([arg]) => arg.data)).toEqual([
      expect.objectContaining({ postJobId: "job-1", platform: "x", status: "pending" }),
      expect.objectContaining({ postJobId: "job-2", platform: "instagram", status: "failed", errorCode: "CONNECTION_GONE" }),
    ]);
    expect(result.storyPostJobId).toBe("job-2");
  });

  it("a failure writing the Story job fails the whole transaction", async () => {
    postJobCreateMock.mockResolvedValueOnce({ id: "job-1" }).mockRejectedValueOnce(new Error("db down"));
    await expect(
      createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media: photo,
        baseCaption: "hi",
        intent: "draft",
        story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
      }),
    ).rejects.toThrow("db down");
  });

  it("without a Story job, writes exactly one job and returns no storyPostJobId", async () => {
    const result = await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "hi",
      intent: "draft",
    });
    expect(postJobCreateMock).toHaveBeenCalledTimes(1);
    expect(postJobCreateMock.mock.calls[0][0].data).not.toHaveProperty("storyOfPostJobId");
    expect(result).not.toHaveProperty("storyPostJobId");
  });

  it("reuse: the Story job is written under the same lock, pointing at the reused item", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "image/jpeg" }));
    const result = await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hi",
      intent: "draft",
      targetPlatforms: ["facebook_page", "instagram"],
      story: { targetPlatforms: ["facebook_page"], facebookMetadata: STORY },
    });

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(postJobCreateMock).toHaveBeenCalledTimes(2);
    expect(postJobCreateMock.mock.calls[1][0].data).toMatchObject({
      mediaItemId: "media-1",
      status: "draft",
      publishMetadata: { targetPlatforms: ["facebook_page"], facebook: { placement: "story" } },
      storyOfPostJobId: "job-1",
    });
    expect(postJobCreateMock.mock.calls[0][0].data).not.toHaveProperty("storyOfPostJobId");
    expect(result.storyPostJobId).toBe("job-2");
  });
});

// Q1 fix 1: a member's Feed and Story pair is held inside the create
// transaction, both jobs or neither.
describe("createPostJobOnly / createPostJobForExistingMedia - an approval hold", () => {
  const photo = {
    storageLocation: "https://example.public.blob.vercel-storage.com/p1.jpg",
    originalFilename: "p1.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 101,
  };
  const STORY = { placement: "story" } as const;
  const submittedAt = new Date("2026-11-14T12:00:00.000Z");
  const when = new Date("2026-12-01T10:00:00.000Z");

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    executeRawMock.mockReset();
    mediaItemCreateMock.mockImplementation((args: { data: object }) =>
      Promise.resolve(makeMediaItem({ id: "media-1", mimeType: "image/jpeg", ...args.data })),
    );
    let jobs = 0;
    postJobCreateMock.mockImplementation(() => {
      jobs += 1;
      return Promise.resolve({ id: `job-${jobs}` });
    });
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
  });

  it("a scheduled member post: both jobs are written as submitted drafts that keep the time", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "hi",
      intent: "draft",
      scheduledFor: when,
      approvalHold: { submittedForApprovalAt: submittedAt, scheduledFor: when },
      story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
    });

    const jobs = postJobCreateMock.mock.calls.map((c) => c[0].data);
    expect(jobs).toHaveLength(2);
    for (const data of jobs) {
      expect(data).toMatchObject({ status: "draft", scheduledFor: when, submittedForApprovalAt: submittedAt });
    }
  });

  it("a member draft with no time: both held, no time written", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ workspaceId: "workspace-1", mimeType: "image/jpeg" }));
    await createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hi",
      intent: "draft",
      approvalHold: { submittedForApprovalAt: submittedAt, scheduledFor: null },
      story: { targetPlatforms: ["facebook_page"], facebookMetadata: STORY },
    });

    const jobs = postJobCreateMock.mock.calls.map((c) => c[0].data);
    expect(jobs).toHaveLength(2);
    for (const data of jobs) {
      expect(data).toMatchObject({ status: "draft", scheduledFor: null, submittedForApprovalAt: submittedAt });
    }
  });

  it("the held Story job failing to write rejects the whole create", async () => {
    postJobCreateMock.mockResolvedValueOnce({ id: "job-1" }).mockRejectedValueOnce(new Error("db down"));
    await expect(
      createPostJobOnly({
        userId: "user-1",
        workspaceId: "workspace-1",
        media: photo,
        baseCaption: "hi",
        intent: "draft",
        approvalHold: { submittedForApprovalAt: submittedAt, scheduledFor: when },
        story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
      }),
    ).rejects.toThrow("db down");
  });

  it("no hold: no submission stamp", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: photo,
      baseCaption: "hi",
      intent: "scheduled",
      scheduledFor: when,
      story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
    });
    for (const call of postJobCreateMock.mock.calls) {
      expect(call[0].data).not.toHaveProperty("submittedForApprovalAt");
    }
  });
});

// G1 (R2 publishing H1): "Post now" (Create, and reuse from Media) gives every
// chosen platform a result, as a scheduled post does at run time, so a platform
// that needs reconnecting is never silently dropped.
describe("createPostJobOnly / createPostJobForExistingMedia - a chosen platform that needs reconnecting", () => {
  const photo = {
    storageLocation: "https://example.public.blob.vercel-storage.com/p1.jpg",
    originalFilename: "p1.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 101,
  };
  const STORY = { placement: "story" } as const;
  const deadX = makeConnection({ id: "c-x", platform: "x", needsReconnect: true });
  const deadIg = makeConnection({ id: "c-ig", platform: "instagram", needsReconnect: true });
  const okIg = makeConnection({ id: "c-ig", platform: "instagram" });
  const okFb = makeConnection({ id: "c-fb", platform: "facebook_page" });

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    executeRawMock.mockReset();

    mediaItemCreateMock.mockResolvedValue(makeMediaItem({ mimeType: "image/jpeg" }));
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "image/jpeg" }));
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
    let jobs = 0;
    postJobCreateMock.mockImplementation(() => {
      jobs += 1;
      return Promise.resolve({ id: `job-${jobs}` });
    });
    postJobResultCreateMock.mockImplementation((args: { data: { postJobId: string; platform: string } }) =>
      Promise.resolve({ id: `${args.data.postJobId}-${args.data.platform}` }),
    );
  });

  const reconnectRow = (postJobId: string, platform: Platform, socialConnectionId: string) => ({
    postJobId,
    workspaceId: "workspace-1",
    platform,
    socialConnectionId,
    status: "failed",
    errorCode: "RECONNECT_REQUIRED",
    errorMessage: `Reconnect ${platform === "x" ? "X" : "Instagram"} in Settings, then retry.`,
  });
  const pendingRow = (postJobId: string, platform: Platform, socialConnectionId: string) => ({
    postJobId,
    workspaceId: "workspace-1",
    platform,
    socialConnectionId,
    status: "pending",
  });
  const rows = () => postJobResultCreateMock.mock.calls.map(([arg]) => arg.data);
  const jobStatuses = () => postJobCreateMock.mock.calls.map(([arg]) => arg.data.status);

  const create = (
    which: "upload" | "reuse",
    extra: { targetPlatforms: Platform[]; story?: { targetPlatforms: Platform[]; instagramMetadata?: typeof STORY } },
  ) =>
    which === "upload"
      ? createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media: photo, baseCaption: "hi", ...extra })
      : createPostJobForExistingMedia({
          userId: "user-1",
          workspaceId: "workspace-1",
          mediaItemId: "media-1",
          baseCaption: "hi",
          ...extra,
        });

  for (const which of ["upload", "reuse"] as const) {
    describe(which, () => {
      it("X dead + Instagram healthy: X gets a failed RECONNECT_REQUIRED row, Instagram a pending one", async () => {
        findManyConnectionsMock.mockResolvedValue([deadX, okIg]);

        const result = await create(which, { targetPlatforms: ["x", "instagram"] });

        expect(rows()).toEqual([reconnectRow("job-1", "x", "c-x"), pendingRow("job-1", "instagram", "c-ig")]);
        // Instagram still publishes, so the job runs.
        expect(jobStatuses()).toEqual(["in_progress"]);
        expect(result.resultIds).toEqual(["job-1-x", "job-1-instagram"]);
      });

      it("X dead only: a failed post with the X row, not NO_CONNECTIONS", async () => {
        findManyConnectionsMock.mockResolvedValue([deadX]);

        const result = await create(which, { targetPlatforms: ["x"] });

        expect(rows()).toEqual([reconnectRow("job-1", "x", "c-x")]);
        expect(jobStatuses()).toEqual(["failed"]);
        expect(result.postJobId).toBe("job-1");
      });

      it("Feed and Story with a dead Instagram: the Story job is written with a failed row", async () => {
        findManyConnectionsMock.mockResolvedValue([deadIg, okFb]);

        const result = await create(which, {
          targetPlatforms: ["instagram", "facebook_page"],
          story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
        });

        expect(rows()).toEqual([
          reconnectRow("job-1", "instagram", "c-ig"),
          pendingRow("job-1", "facebook_page", "c-fb"),
          reconnectRow("job-2", "instagram", "c-ig"),
        ]);
        expect(jobStatuses()).toEqual(["in_progress", "failed"]);
        expect(result.storyPostJobId).toBe("job-2");
        expect(postJobCreateMock.mock.calls[1][0].data.storyOfPostJobId).toBe("job-1");
      });

      it("healthy connections: every row pending and the job in progress, as before", async () => {
        findManyConnectionsMock.mockResolvedValue([okIg, okFb]);

        await create(which, {
          targetPlatforms: ["instagram", "facebook_page"],
          story: { targetPlatforms: ["instagram"], instagramMetadata: STORY },
        });

        expect(rows()).toEqual([
          pendingRow("job-1", "instagram", "c-ig"),
          pendingRow("job-1", "facebook_page", "c-fb"),
          pendingRow("job-2", "instagram", "c-ig"),
        ]);
        expect(jobStatuses()).toEqual(["in_progress", "in_progress"]);
      });
    });
  }

  it("a post without a file: a dead X gets its failed row too", async () => {
    findManyConnectionsMock.mockResolvedValue([deadX]);

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: null,
      baseCaption: "hi",
      targetPlatforms: ["x"],
    });

    expect(rows()).toEqual([reconnectRow("job-1", "x", "c-x")]);
    expect(jobStatuses()).toEqual(["failed"]);
  });
});

// R21 publishing-flow L2: nothing reads a post's location, so none is stored:
// not on the Media item, not in any job's publishMetadata (Feed and Story,
// Repeat), upload or reuse alike.
describe("no location is stored (R21 publishing-flow L2)", () => {
  const video = {
    storageLocation: "https://example.public.blob.vercel-storage.com/v1.mp4",
    originalFilename: "v1.mp4",
    mimeType: "video/mp4",
    sizeBytes: 1000,
  };
  const times = [new Date("2026-12-01T09:00:00.000Z"), new Date("2026-12-08T09:00:00.000Z")];
  const jobData = () => postJobCreateMock.mock.calls.map((c) => c[0].data as { publishMetadata?: unknown });

  beforeEach(() => {
    mediaItemCreateMock.mockReset();
    mediaItemUpdateMock.mockReset();
    findUniqueMock.mockReset();
    findManyConnectionsMock.mockReset();
    postJobCreateMock.mockReset();
    postJobResultCreateMock.mockReset();
    executeRawMock.mockReset();
    findManyConnectionsMock.mockResolvedValue([makeConnection({ id: "c-yt", platform: "youtube" })]);
    mediaItemCreateMock.mockImplementation((args: { data: object }) =>
      Promise.resolve(makeMediaItem({ id: "media-1", mimeType: "video/mp4", ...args.data })),
    );
    let jobs = 0;
    postJobCreateMock.mockImplementation(() => {
      jobs += 1;
      return Promise.resolve({ id: `job-${jobs}` });
    });
    postJobResultCreateMock.mockImplementation((args: { data: object }) => Promise.resolve({ id: "r", ...args.data }));
    mediaItemUpdateMock.mockResolvedValue(makeMediaItem());
  });

  const reuse = (extra: object = {}) =>
    createPostJobForExistingMedia({
      userId: "user-1",
      workspaceId: "workspace-1",
      mediaItemId: "media-1",
      baseCaption: "hello",
      ...extra,
    });
  const noLocation = () => {
    for (const data of jobData()) {
      if (data.publishMetadata !== undefined) expect(data.publishMetadata).not.toHaveProperty("location");
    }
    for (const call of mediaItemCreateMock.mock.calls) {
      expect((call[0] as { data: { metadata?: unknown } }).data.metadata).toBeUndefined();
    }
    for (const call of mediaItemUpdateMock.mock.calls) {
      expect((call[0] as { data: object }).data).not.toHaveProperty("metadata");
    }
  };

  it("a new upload: its options only, and no publishMetadata when it has none", async () => {
    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: video,
      baseCaption: "hello",
      intent: "draft",
      youtubeMetadata: { privacyStatus: "public" },
    });
    await createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media: video, baseCaption: "hello", intent: "draft" });

    expect(jobData().map((d) => d.publishMetadata)).toEqual([{ youtube: { privacyStatus: "public" } }, undefined]);
    noLocation();
  });

  it("a reused item whose metadata holds an old location: the item is untouched and the job has none", async () => {
    findUniqueMock.mockResolvedValue(
      makeMediaItem({ mimeType: "video/mp4", metadata: { location: { description: "Dania Beach" } } }),
    );

    await reuse();

    expect(jobData().map((d) => d.publishMetadata)).toEqual([undefined]);
    noLocation();
  });

  it("the lock re-check does not read the item's metadata", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "video/mp4" }));
    await reuse();
    expect((findUniqueMock.mock.calls[1][0] as { select: object }).select).toEqual({ workspaceId: true, deletedAt: true });
  });

  it("Feed and Story, and Repeat: no job carries a location, upload and reuse", async () => {
    findUniqueMock.mockResolvedValue(makeMediaItem({ mimeType: "video/mp4" }));
    const story = { targetPlatforms: ["instagram" as const], instagramMetadata: { placement: "story" as const } };
    const series = { series: { seriesId: "series-1", times }, intent: "scheduled" as const, scheduledFor: times[0] };

    await createPostJobOnly({
      userId: "user-1",
      workspaceId: "workspace-1",
      media: video,
      baseCaption: "hello",
      intent: "scheduled",
      scheduledFor: times[0],
      story,
    });
    await reuse({ intent: "scheduled", scheduledFor: times[0], story });
    await createPostJobOnly({ userId: "user-1", workspaceId: "workspace-1", media: video, baseCaption: "hello", ...series });
    await reuse(series);

    expect(jobData()).toHaveLength(8);
    noLocation();
  });
});

