import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mediaFindMany, mediaCount, framesFindMany, workspaceFindUnique } = vi.hoisted(() => ({
  mediaFindMany: vi.fn(),
  mediaCount: vi.fn(),
  framesFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    mediaItem: { findMany: mediaFindMany, count: mediaCount },
    mediaVideoFrames: { findMany: framesFindMany },
    workspace: { findUnique: workspaceFindUnique },
  },
}));

import type { Prisma as PrismaTypes } from "@prisma/client";

import { countLeftOutFiles, leaveOutUnapprovedFiles, loadAutoFillPool, loadFirstFrames } from "./pool";

const now = new Date("2026-12-17T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const FRAME = "data:image/jpeg;base64,AAAA";

beforeEach(() => {
  vi.resetAllMocks();
  workspaceFindUnique.mockResolvedValue({ requireApproval: false, members: [{ userId: "owner-1" }] });
});

describe("loadAutoFillPool", () => {
  it("asks for unused, not-skipped, recent photos and videos with frames, newest first", async () => {
    mediaFindMany.mockResolvedValue([]);
    await loadAutoFillPool("ws1", now);

    const args = mediaFindMany.mock.calls[0][0];
    expect(args.where).toEqual({
      workspaceId: "ws1",
      deletedAt: null,
      lastUsedAt: null,
      autoFillSkippedAt: null,
      // Never a picture the app made: cancelling its post must not bring it back.
      pictureWords: null,
      createdAt: { gte: new Date(now.getTime() - 60 * DAY) },
      OR: [
        { mimeType: { startsWith: "image/", not: "image/gif" } },
        {
          mimeType: { startsWith: "video/" },
          videoFrames: { is: { frames: { not: Prisma.DbNull } } },
        },
      ],
    });
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(args.take).toBe(300);
  });

  // Red team 2026-12-24: a member's own post waits for an owner when the
  // workspace requires approval (lib/approval.ts), so auto-fill must not post
  // that member's upload unseen. Owner uploads and files sent through an
  // upload link (recorded under the owner who made the link) stay in.
  it("with approval required, leaves out files a member uploaded and keeps owner and upload-link files", async () => {
    workspaceFindUnique.mockResolvedValue({ requireApproval: true, members: [{ userId: "owner-1" }, { userId: "owner-2" }] });
    mediaFindMany.mockResolvedValue([]);
    await loadAutoFillPool("ws1", now);

    expect(workspaceFindUnique).toHaveBeenCalledWith({
      where: { id: "ws1" },
      select: { requireApproval: true, members: { where: { role: "owner" }, select: { userId: true } } },
    });
    expect(mediaFindMany.mock.calls[0][0].where.AND).toEqual([
      {
        OR: [
          { userId: { in: ["owner-1", "owner-2"] } },
          { metadata: { path: ["source"], equals: "upload_link" } },
        ],
      },
    ]);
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
      { id: "a", mimeType: "image/jpeg", storageLocation: "https://b/a.jpg", sizeBytes: 5, createdAt, userId: "u1", metadata: null, videoFrames: null },
      { id: "b", mimeType: "video/mp4", storageLocation: "https://b/b.mp4", sizeBytes: 9, createdAt, userId: "u1", metadata: { source: "upload_link", linkId: "l1", senderName: "Anna" }, videoFrames: { durationSec: 12.5 } },
    ]);
    expect(await loadAutoFillPool("ws1", now)).toEqual([
      { id: "a", mimeType: "image/jpeg", storageLocation: "https://b/a.jpg", sizeBytes: 5, kind: "photo", durationSec: null, createdAt, sender: '["member","u1"]' },
      { id: "b", mimeType: "video/mp4", storageLocation: "https://b/b.mp4", sizeBytes: 9, kind: "video", durationSec: 12.5, createdAt, sender: '["link","l1","Anna"]' },
    ]);
  });
});

const photoRow = (id: string) => ({
  id, mimeType: "image/jpeg", storageLocation: "https://b/x.jpg", sizeBytes: 1, createdAt: now, userId: "u1", metadata: null, videoFrames: null,
});
const videoRow = (id: string) => ({ ...photoRow(id), mimeType: "video/mp4", videoFrames: { durationSec: 5 } });
const videosOnly = (file: { kind: string }) => file.kind === "video";

describe("files no platform takes", () => {
  it("are dropped before the 30 are cut, so 40 newer photos don't hide a video", async () => {
    mediaFindMany.mockResolvedValue([...Array.from({ length: 40 }, (_, i) => photoRow(`p${i}`)), videoRow("v")]);
    expect((await loadAutoFillPool("ws1", now, videosOnly)).map((file) => file.id)).toEqual(["v"]);
    expect(await loadAutoFillPool("ws1", now)).toHaveLength(30);
  });

  it("are counted for the email, with the videos that have no stills", async () => {
    mediaFindMany.mockResolvedValue([photoRow("a"), photoRow("b"), videoRow("v")]);
    mediaCount.mockResolvedValue(2);
    expect(await countLeftOutFiles("ws1", now, videosOnly)).toEqual({ videosWithoutStills: 2, needApproval: 0, noPlatform: 2 });
    // No approval needed: only the videos are counted.
    expect(mediaCount).toHaveBeenCalledTimes(1);
    expect(mediaCount.mock.calls[0][0].where).toMatchObject({
      workspaceId: "ws1",
      mimeType: { startsWith: "video/" },
      lastUsedAt: null,
      OR: [{ videoFrames: { is: null } }, { videoFrames: { is: { frames: { equals: Prisma.DbNull } } } }],
    });
  });

  it("with approval required, members' files are all files less the ones auto-fill may use", async () => {
    workspaceFindUnique.mockResolvedValue({ requireApproval: true, members: [{ userId: "owner-1" }] });
    mediaFindMany.mockResolvedValue([]);
    mediaCount.mockImplementation(async ({ where }: { where: { AND?: unknown; mimeType?: unknown } }) =>
      where.mimeType ? 0 : where.AND ? 3 : 7,
    );
    expect(await countLeftOutFiles("ws1", now, () => true)).toEqual({ videosWithoutStills: 0, needApproval: 4, noPlatform: 0 });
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

// Review 27 Dec 2026: an account deletion hands the person's files to an owner,
// and a member's unreviewed upload then passed as the owner's own.
describe("leaveOutUnapprovedFiles", () => {
  const updateMany = vi.fn();
  const tx = { workspace: { findUnique: workspaceFindUnique }, mediaItem: { findMany: mediaFindMany, updateMany } } as unknown as PrismaTypes.TransactionClient;
  const theirs = {
    workspaceId: "ws1",
    userId: "leaver",
    deletedAt: null,
    lastUsedAt: null,
    autoFillSkippedAt: null,
    pictureWords: null,
    createdAt: { gte: new Date(now.getTime() - 60 * DAY) },
  };

  it("with approval required, marks the leaver's unused files but not the ones sent through an upload link", async () => {
    workspaceFindUnique.mockResolvedValue({ requireApproval: true, members: [{ userId: "owner-1" }] });
    mediaFindMany.mockResolvedValue([{ id: "by-link" }]);
    await leaveOutUnapprovedFiles(tx, { workspaceId: "ws1", userId: "leaver", now });
    expect(mediaFindMany).toHaveBeenCalledWith({
      where: { ...theirs, AND: [{ OR: [{ userId: { in: ["owner-1"] } }, { metadata: { path: ["source"], equals: "upload_link" } }] }] },
      select: { id: true },
    });
    expect(updateMany.mock.calls).toEqual([[{ where: { ...theirs, id: { notIn: ["by-link"] } }, data: { autoFillSkippedAt: now } }]]);
  });

  it("without approval it marks nothing: auto-fill used those files already", async () => {
    await leaveOutUnapprovedFiles(tx, { workspaceId: "ws1", userId: "leaver", now });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
