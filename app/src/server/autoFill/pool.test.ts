import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mediaFindMany, framesFindMany } = vi.hoisted(() => ({
  mediaFindMany: vi.fn(),
  framesFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    mediaItem: { findMany: mediaFindMany },
    mediaVideoFrames: { findMany: framesFindMany },
  },
}));

import { loadAutoFillPool, loadFirstFrames } from "./pool";

const now = new Date("2026-12-17T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FRAME = "data:image/jpeg;base64,AAAA";

beforeEach(() => {
  vi.resetAllMocks();
});

describe("loadAutoFillPool", () => {
  it("asks for unused, not-skipped, recent photos and videos with frames, newest first, at most 30", async () => {
    mediaFindMany.mockResolvedValue([]);
    await loadAutoFillPool("ws1", now);

    const args = mediaFindMany.mock.calls[0][0];
    expect(args.where).toEqual({
      workspaceId: "ws1",
      deletedAt: null,
      lastUsedAt: null,
      autoFillSkippedAt: null,
      createdAt: { gte: new Date(now.getTime() - 60 * DAY) },
      OR: [
        { mimeType: { startsWith: "image/" } },
        {
          mimeType: { startsWith: "video/" },
          videoFrames: { is: { frames: { not: Prisma.DbNull } } },
        },
      ],
    });
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(args.take).toBe(30);
  });

  it("never selects the frames", async () => {
    mediaFindMany.mockResolvedValue([]);
    await loadAutoFillPool("ws1", now);
    const select = mediaFindMany.mock.calls[0][0].select;
    expect(select.videoFrames).toEqual({ select: { durationSec: true } });
    expect(JSON.stringify(select)).not.toContain("frames: true");
    expect(select.frames).toBeUndefined();
  });

  it("bounds the date at 60 days, so a 61-day-old file is out", async () => {
    mediaFindMany.mockResolvedValue([]);
    await loadAutoFillPool("ws1", now);
    const gte: Date = mediaFindMany.mock.calls[0][0].where.createdAt.gte;
    expect(new Date(now.getTime() - 61 * DAY).getTime()).toBeLessThan(gte.getTime());
    expect(new Date(now.getTime() - 59 * DAY).getTime()).toBeGreaterThan(gte.getTime());
  });

  it("maps rows to pool files with kind and duration", async () => {
    const createdAt = new Date("2026-12-10T00:00:00Z");
    mediaFindMany.mockResolvedValue([
      { id: "a", mimeType: "image/jpeg", storageLocation: "https://b/a.jpg", sizeBytes: 5, createdAt, videoFrames: null },
      { id: "b", mimeType: "video/mp4", storageLocation: "https://b/b.mp4", sizeBytes: 9, createdAt, videoFrames: { durationSec: 12.5 } },
    ]);
    expect(await loadAutoFillPool("ws1", now)).toEqual([
      { id: "a", mimeType: "image/jpeg", storageLocation: "https://b/a.jpg", sizeBytes: 5, kind: "photo", durationSec: null, createdAt },
      { id: "b", mimeType: "video/mp4", storageLocation: "https://b/b.mp4", sizeBytes: 9, kind: "video", durationSec: 12.5, createdAt },
    ]);
  });
});

describe("loadFirstFrames", () => {
  it("returns every stored frame per file, scoped to the workspace, skipping unparsable values", async () => {
    framesFindMany.mockResolvedValue([
      { mediaItemId: "a", frames: [FRAME, FRAME] },
      { mediaItemId: "b", frames: "nonsense" },
      { mediaItemId: "c", frames: [] },
    ]);
    const result = await loadFirstFrames(["a", "b", "c"], "ws1");
    expect(framesFindMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws1",
      mediaItemId: { in: ["a", "b", "c"] },
    });
    expect([...result.keys()]).toEqual(["a"]);
    expect(result.get("a")).toEqual([FRAME, FRAME]);
  });

  it("does not query for an empty list", async () => {
    expect((await loadFirstFrames([], "ws1")).size).toBe(0);
    expect(framesFindMany).not.toHaveBeenCalled();
  });
});
