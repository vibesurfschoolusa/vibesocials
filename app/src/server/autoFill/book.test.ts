import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Platform } from "@prisma/client";

const { jobFindFirst, mediaFindFirst, createJob, checkLimit } = vi.hoisted(() => ({
  jobFindFirst: vi.fn(),
  mediaFindFirst: vi.fn(),
  createJob: vi.fn(),
  checkLimit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { postJob: { findFirst: jobFindFirst }, mediaItem: { findFirst: mediaFindFirst } },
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
    mediaFindFirst.mockResolvedValue({ lastUsedAt: null });
    checkLimit.mockResolvedValue(null);
    createJob.mockResolvedValue({ postJobId: "j" });
  });

  it("books two items as scheduled posts with their times and the run id", async () => {
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { file: file("a"), caption: "one", at: at1 },
        { file: file("b"), caption: "two", at: at2 },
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
    await bookAutoFillPosts({ ...base, items: [{ file: video, caption: "c", at: at1 }] });
    expect(createJob.mock.calls[0][0].targetPlatforms).toEqual(["youtube", "instagram"]);
    expect(createJob.mock.calls[0][0].youtubeMetadata).toEqual({ privacyStatus: "unlisted" });
    await bookAutoFillPosts({ ...base, items: [{ file: file("p"), caption: "c", at: at1 }] });
    expect("youtubeMetadata" in createJob.mock.calls[1][0]).toBe(false);
  });

  it("skips a file that is gone and still books the next", async () => {
    createJob.mockRejectedValueOnce(new MediaItemUnavailableError("NOT_FOUND", "gone"));
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { file: file("a"), caption: "one", at: at1 },
        { file: file("b"), caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 1 });
  });

  it("rethrows an error that is not a missing file", async () => {
    createJob.mockRejectedValueOnce(new Error("db down"));
    await expect(bookAutoFillPosts({ ...base, items: [{ file: file("a"), caption: "x", at: at1 }] })).rejects.toThrow("db down");
  });

  it("skips a day the limit refuses", async () => {
    checkLimit.mockResolvedValueOnce({ message: "full" });
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { file: file("a"), caption: "one", at: at1 },
        { file: file("b"), caption: "two", at: at2 },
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
        { file: file("a"), caption: "one", at: at1 },
        { file: file("b"), caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 0 });
    expect(jobFindFirst.mock.calls[0][0].where).toMatchObject({ workspaceId: "ws1", mediaItemId: "a", autoFillRunId: "run1" });
    expect(createJob).toHaveBeenCalledTimes(1);
  });

  it("skips a file used since the pick (R5) and still books the next", async () => {
    mediaFindFirst.mockResolvedValueOnce({ lastUsedAt: new Date() });
    const out = await bookAutoFillPosts({
      ...base,
      items: [
        { file: file("a"), caption: "one", at: at1 },
        { file: file("b"), caption: "two", at: at2 },
      ],
    });
    expect(out).toEqual({ booked: 1, skipped: 1 });
    expect(mediaFindFirst.mock.calls[0][0].where).toMatchObject({ id: "a", workspaceId: "ws1" });
    expect(createJob.mock.calls[0][0].mediaItemId).toBe("b");
  });

  it("skips a file with no platform left", async () => {
    const out = await bookAutoFillPosts({
      ...base,
      usable: new Set<Platform>(),
      items: [{ file: file("a"), caption: "x", at: at1 }],
    });
    expect(out).toEqual({ booked: 0, skipped: 1 });
    expect(createJob).not.toHaveBeenCalled();
  });
});
