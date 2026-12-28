import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../../__test-helpers__/workspaceContextMock";

const {
  getWorkspaceContextMock,
  updateManyMock,
  findFirstMock,
  findUniqueMock,
  mediaUpdateManyMock,
  checkRateLimitMock,
  transactionMock,
  executeRawMock,
  postCountMock,
  photoCountMock,
} = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  updateManyMock: vi.fn(),
  findFirstMock: vi.fn(),
  findUniqueMock: vi.fn(),
  mediaUpdateManyMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  transactionMock: vi.fn(),
  executeRawMock: vi.fn(),
  postCountMock: vi.fn(),
  photoCountMock: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { updateMany: updateManyMock, findFirst: findFirstMock, findUnique: findUniqueMock },
    mediaItem: { updateMany: mediaUpdateManyMock },
    $transaction: transactionMock,
  },
}));

import { POST } from "./route";

const req = { json: async () => ({ workspaceId: "ws-1" }) } as unknown as NextRequest;
const ctx = { params: Promise.resolve({ postJobId: "job-1" }) };

function job(overrides: Record<string, unknown> = {}) {
  return {
    status: "scheduled",
    submittedForApprovalAt: null,
    approvedAt: null,
    mediaItemId: "media-1",
    autoFillRunId: null,
    media: [],
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of [
    getWorkspaceContextMock,
    updateManyMock,
    findFirstMock,
    findUniqueMock,
    mediaUpdateManyMock,
    checkRateLimitMock,
    transactionMock,
    executeRawMock,
    postCountMock,
    photoCountMock,
  ]) {
    mock.mockReset();
  }
  // The same spies through the transaction, so a write is recorded wherever it is made.
  transactionMock.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback({
      $executeRaw: executeRawMock,
      mediaItem: { updateMany: mediaUpdateManyMock },
      postJob: { count: postCountMock },
      postJobMedia: { count: photoCountMock },
    }),
  );
  // By default no other post uses the file.
  postCountMock.mockResolvedValue(0);
  photoCountMock.mockResolvedValue(0);
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  updateManyMock.mockResolvedValue({ count: 1 });
  findUniqueMock.mockResolvedValue({ mediaItemId: "media-1", media: [] });
  mediaUpdateManyMock.mockResolvedValue({ count: 1 });
});

/** The calls that mark a file out of auto-fill (the retention stamp writes lastUsedAt instead). */
const markCalls = () =>
  mediaUpdateManyMock.mock.calls.filter(([args]) => "autoFillSkippedAt" in (args.data as Record<string, unknown>));

/** R20: the calls that give the file back its never-used state. */
const unusedCalls = () =>
  mediaUpdateManyMock.mock.calls.filter(([args]) => (args.data as Record<string, unknown>).lastUsedAt === null);

describe("cancelling an auto-filled post", () => {
  it("marks its file out of later weeks, scoped to the workspace", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(markCalls()).toEqual([
      [
        {
          where: { id: "media-1", workspaceId: "ws-1", autoFillSkippedAt: null, pictureWords: null },
          data: { autoFillSkippedAt: expect.any(Date) },
        },
      ],
    ]);
  });

  it("marks every photo of a post with several, once each, and one failing leaves the others marked", async () => {
    const media = ["media-1", "media-2", "media-3"].map((mediaItemId) => ({ mediaItemId }));
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1", media }));
    mediaUpdateManyMock.mockImplementation(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      if ("autoFillSkippedAt" in args.data && args.where.id === "media-2") throw new Error("db blip");
      return { count: 1 };
    });
    expect((await POST(req, ctx)).status).toBe(200);
    expect(markCalls().map(([args]) => args.where.id)).toEqual(["media-1", "media-2", "media-3"]);
    expect(unusedCalls().map(([args]) => args.where.id)).toEqual(["media-1", "media-3"]);
  });

  it("leaves a hand-made post's file alone", async () => {
    findFirstMock.mockResolvedValue(job());
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(markCalls()).toEqual([]);
  });

  it("marks nothing when the cancel loses its race", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    updateManyMock.mockResolvedValue({ count: 0 });
    const res = await POST(req, ctx);
    expect(res.status).toBe(409);
    expect(markCalls()).toEqual([]);
  });

  it("still answers the normal success when the mark write fails", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    // Only the mark write fails; the retention stamp in the cancel itself still works.
    mediaUpdateManyMock.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      if ("autoFillSkippedAt" in args.data) throw new Error("db blip");
      return { count: 1 };
    });
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "cancelled" });
  });

  it("marks nothing for an auto-filled post that has no file", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1", mediaItemId: null }));
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "cancelled" });
    expect(markCalls()).toEqual([]);
  });
});

// R20: auto-fill books only files never used, and booking (and the cancel's
// own stamp) set lastUsedAt, which keeps a file out of the pool for good. With
// no other post on the file, the cancel sets it back to never used, so the
// Undo in Media brings it back and the retention sweep keeps it.
describe("cancelling an auto-filled post: the file's last use", () => {
  it("is cleared after the cancel's stamp when no other post uses the file", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(unusedCalls()).toEqual([
      [{ where: { id: "media-1", workspaceId: "ws-1", pictureWords: null }, data: { lastUsedAt: null } }],
    ]);
    const stamp = mediaUpdateManyMock.mock.calls.findIndex(([args]) => args.data.lastUsedAt instanceof Date);
    const cleared = mediaUpdateManyMock.mock.calls.findIndex(([args]) => args.data.lastUsedAt === null);
    expect(stamp).toBeGreaterThanOrEqual(0);
    expect(cleared).toBeGreaterThan(stamp);
  });

  // The sweep's rule (POSTED_JOB_FILTER): a cancelled post a person made still
  // counts as posted, so its file keeps its clock; only cancelled auto-filled
  // posts do not count.
  it("asks only about posts that count as posted, as the file or as a later photo, in the workspace", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    await POST(req, ctx);
    const posted = { OR: [{ autoFillRunId: null }, { status: { not: "cancelled" } }] };
    expect(postCountMock).toHaveBeenCalledWith({
      where: { mediaItemId: "media-1", workspaceId: "ws-1", ...posted },
    });
    expect(photoCountMock).toHaveBeenCalledWith({
      where: { mediaItemId: "media-1", postJob: { workspaceId: "ws-1", ...posted } },
    });
  });

  it("locks the file's row before it counts, the lock a new post on the file takes", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    await POST(req, ctx);
    expect(transactionMock).toHaveBeenCalledTimes(1);
    const lockSql = (executeRawMock.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(lockSql).toContain('FROM "MediaItem"');
    expect(lockSql).toContain("FOR UPDATE");
    expect(executeRawMock.mock.calls[0].slice(1)).toEqual(["media-1", "ws-1"]);
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(postCountMock.mock.invocationCallOrder[0]);
  });

  it("is kept when another post that is not cancelled uses the file", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    postCountMock.mockResolvedValue(1);
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(unusedCalls()).toEqual([]);
    expect(markCalls()).toHaveLength(1);
  });

  it("is kept when a post that is not cancelled uses the file as a later photo", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    photoCountMock.mockResolvedValue(1);
    await POST(req, ctx);
    expect(unusedCalls()).toEqual([]);
  });

  it("is kept for a hand-made post", async () => {
    findFirstMock.mockResolvedValue(job());
    await POST(req, ctx);
    expect(unusedCalls()).toEqual([]);
    expect(transactionMock).not.toHaveBeenCalled();
  });
});
