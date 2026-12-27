import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Platform } from "@prisma/client";

const { jobFindFirst, mediaFindMany, createJob, checkLimit } = vi.hoisted(() => ({
  jobFindFirst: vi.fn(),
  mediaFindMany: vi.fn(),
  createJob: vi.fn(),
  checkLimit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { postJob: { findFirst: jobFindFirst }, mediaItem: { findMany: mediaFindMany } },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkDailyPostLimit: checkLimit }));
vi.mock("@/server/jobs/posting", () => ({
  createPostJobForExistingMedia: createJob,
  MediaItemUnavailableError: class MediaItemUnavailableError extends Error {
    code = "NOT_FOUND";
  },
}));

import { MediaItemUnavailableError } from "@/server/jobs/posting";

import { bookAutoFillPosts, platformsForFile } from "./book";
import type { PoolFile } from "./pool";

const ALL: Platform[] = ["instagram", "facebook_page", "google_business_profile", "youtube", "x", "linkedin", "pinterest"];

function file(id: string, over: Partial<PoolFile> = {}): PoolFile {
  return {
    id,
    mimeType: "image/jpeg",
    storageLocation: `blob/${id}`,
    sizeBytes: 1000,
    kind: "photo",
    durationSec: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    sender: "anna",
    ...over,
  };
}

describe("platformsForFile", () => {
  it("leaves YouTube out for a photo", () => {
    const got = platformsForFile(ALL, new Set(ALL), file("a"));
    expect(got).not.toContain("youtube");
    expect(got).toContain("instagram");
  });

  it("leaves Google out for a 45-second video", () => {
    const got = platformsForFile(ALL, new Set(ALL), { mimeType: "video/mp4", sizeBytes: 5_000_000, durationSec: 45 });
    expect(got).not.toContain("google_business_profile");
    expect(got).toContain("youtube");
  });

  it("leaves out a platform that is not usable", () => {
    const usable = new Set(ALL.filter((p) => p !== "linkedin"));
    expect(platformsForFile(ALL, usable, file("a"))).not.toContain("linkedin");
  });

  it("never includes TikTok", () => {
    const withTikTok: Platform[] = [...ALL, "tiktok"];
    expect(platformsForFile(withTikTok, new Set(withTikTok), file("a"))).not.toContain("tiktok");
  });
});

describe("bookAutoFillPosts", () => {
  const at1 = new Date("2026-12-21T15:00:00Z");
  const at2 = new Date("2026-12-22T15:00:00Z");
  const base = {
    runId: "run1",
    workspaceId: "ws1",
    userId: "u1",
    ticked: ["instagram", "youtube"] as Platform[],
    usable: new Set<Platform>(["instagram", "youtube"]),
    youtubePrivacy: "unlisted" as const,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    jobFindFirst.mockResolvedValue(null);
    mediaFindMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, lastUsedAt: null })),
    );
    checkLimit.mockResolvedValue(null);
    createJob.mockResolvedValue({ postJobId: "j" });
  });

  it("books two items as scheduled posts with their times and the run id", async () => {
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { files: [file("a")], caption: "one", at: at1 },
        { files: [file("b")], caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 2, skipped: 0 });
    expect(createJob).toHaveBeenNthCalledWith(1, {
      userId: "u1",
      workspaceId: "ws1",
      mediaItemId: "a",
      baseCaption: "one",
      intent: "scheduled",
      scheduledFor: at1,
      targetPlatforms: ["instagram"],
      autoFillRunId: "run1",
    });
    expect(createJob.mock.calls[1][0]).toMatchObject({ mediaItemId: "b", scheduledFor: at2, autoFillRunId: "run1" });
  });

  it("adds YouTube metadata only when YouTube is a target", async () => {
    const video = file("v", { mimeType: "video/mp4", kind: "video", durationSec: 30 });
    await bookAutoFillPosts({ ...base, items: [{ files: [video], caption: "c", at: at1 }] });
    expect(createJob.mock.calls[0][0].targetPlatforms).toEqual(["youtube", "instagram"]);
    expect(createJob.mock.calls[0][0].youtubeMetadata).toEqual({ privacyStatus: "unlisted" });
    await bookAutoFillPosts({ ...base, items: [{ files: [file("p")], caption: "c", at: at1 }] });
    expect("youtubeMetadata" in createJob.mock.calls[1][0]).toBe(false);
  });

  it("skips a file that is gone and still books the next", async () => {
    createJob.mockRejectedValueOnce(new MediaItemUnavailableError("NOT_FOUND", "gone"));
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { files: [file("a")], caption: "one", at: at1 },
        { files: [file("b")], caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 1 });
  });

  it("rethrows an error that is not a missing file", async () => {
    createJob.mockRejectedValueOnce(new Error("db down"));
    await expect(bookAutoFillPosts({ ...base, items: [{ files: [file("a")], caption: "x", at: at1 }] })).rejects.toThrow("db down");
  });

  it("skips a day the limit refuses", async () => {
    checkLimit.mockResolvedValueOnce({ message: "full" });
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { files: [file("a")], caption: "one", at: at1 },
        { files: [file("b")], caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 1 });
    expect(checkLimit).toHaveBeenCalledWith({ workspaceId: "ws1", day: at1, mode: "schedule" });
    expect(createJob.mock.calls[0][0].mediaItemId).toBe("b");
  });

  it("does not book a file this run already booked, and does not count it as skipped", async () => {
    jobFindFirst.mockResolvedValueOnce({ id: "old" });
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { files: [file("a")], caption: "one", at: at1 },
        { files: [file("b")], caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 0 });
    expect(jobFindFirst.mock.calls[0][0].where).toEqual({
      workspaceId: "ws1",
      autoFillRunId: "run1",
      OR: [{ mediaItemId: { in: ["a"] } }, { media: { some: { mediaItemId: { in: ["a"] } } } }],
    });
    expect(createJob).toHaveBeenCalledTimes(1);
  });

  it("skips a file used since the pick (R5) and still books the next", async () => {
    mediaFindMany.mockResolvedValueOnce([{ id: "a", lastUsedAt: new Date() }]);
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { files: [file("a")], caption: "one", at: at1 },
        { files: [file("b")], caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 1 });
    expect(mediaFindMany.mock.calls[0][0].where).toEqual({ id: { in: ["a"] }, workspaceId: "ws1", deletedAt: null });
    expect(createJob.mock.calls[0][0].mediaItemId).toBe("b");
  });

  it("skips a file with no platform left", async () => {
    const out = await bookAutoFillPosts({
      ...base,
      usable: new Set<Platform>(),
      items: [{ files: [file("a")], caption: "x", at: at1 }],
    });
    expect(out).toEqual({ booked: 0, skipped: 1 });
    expect(createJob).not.toHaveBeenCalled();
  });

  describe("a post with several photos", () => {
    const set = () => [{ files: [file("a"), file("b"), file("c")], caption: "one", at: at1 }];

    it("books one post with the photos in order", async () => {
      expect(await bookAutoFillPosts({ ...base, items: set() })).toEqual({ booked: 1, skipped: 0 });
      expect(createJob).toHaveBeenCalledTimes(1);
      expect(createJob.mock.calls[0][0]).toMatchObject({ mediaItemId: "a", morePhotoIds: ["b", "c"], targetPlatforms: ["instagram"] });
    });

    it("leaves out a photo deleted or used since the pick, and the others go", async () => {
      mediaFindMany.mockResolvedValueOnce([{ id: "b", lastUsedAt: new Date() }, { id: "c", lastUsedAt: null }]);
      expect(await bookAutoFillPosts({ ...base, items: set() })).toEqual({ booked: 1, skipped: 0 });
      expect(createJob.mock.calls[0][0].mediaItemId).toBe("c");
      expect("morePhotoIds" in createJob.mock.calls[0][0]).toBe(false);
    });

    it("a photo deleted while the post is made: tries once more without it", async () => {
      createJob.mockRejectedValueOnce(new MediaItemUnavailableError("MEDIA_DELETED", "gone"));
      mediaFindMany.mockResolvedValueOnce(["a", "b", "c"].map((id) => ({ id, lastUsedAt: null })));
      mediaFindMany.mockResolvedValueOnce(["a", "c"].map((id) => ({ id, lastUsedAt: null })));
      expect(await bookAutoFillPosts({ ...base, items: set() })).toEqual({ booked: 1, skipped: 0 });
      expect(createJob.mock.lastCall?.[0]).toMatchObject({ mediaItemId: "a", morePhotoIds: ["c"], scheduledFor: at1 });
    });

    it("gives up after that second try, and still books the next post", async () => {
      createJob.mockRejectedValueOnce(new MediaItemUnavailableError("MEDIA_DELETED", "gone"));
      createJob.mockRejectedValueOnce(new MediaItemUnavailableError("MEDIA_DELETED", "gone"));
      const items = [...set(), { files: [file("d")], caption: "two", at: at2 }];
      expect(await bookAutoFillPosts({ ...base, items })).toEqual({ booked: 1, skipped: 1 });
      expect(createJob.mock.lastCall?.[0].mediaItemId).toBe("d");
    });

    it("a retried step books it once, even when its first photo was deleted since", async () => {
      jobFindFirst.mockResolvedValueOnce({ id: "old" });
      expect(await bookAutoFillPosts({ ...base, items: set() })).toEqual({ booked: 0, skipped: 0 });
      expect(jobFindFirst.mock.calls[0][0].where.OR).toEqual([
        { mediaItemId: { in: ["a", "b", "c"] } },
        { media: { some: { mediaItemId: { in: ["a", "b", "c"] } } } },
      ]);
      expect(createJob).not.toHaveBeenCalled();
    });

    it("goes to no platform that refuses one of its photos", async () => {
      const platforms: Platform[] = ["instagram", "facebook_page"];
      await bookAutoFillPosts({
        ...base,
        ticked: platforms,
        usable: new Set(platforms),
        items: [{ files: [file("a"), file("w", { mimeType: "image/webp" })], caption: "one", at: at1 }],
      });
      expect(createJob.mock.calls[0][0].targetPlatforms).toEqual(["instagram"]);
    });
  });
});
