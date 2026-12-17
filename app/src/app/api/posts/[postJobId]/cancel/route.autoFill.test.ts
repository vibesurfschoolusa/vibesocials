import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../../__test-helpers__/workspaceContextMock";

const { getWorkspaceContextMock, updateManyMock, findFirstMock, findUniqueMock, mediaUpdateManyMock, checkRateLimitMock } =
  vi.hoisted(() => ({
    getWorkspaceContextMock: vi.fn(),
    updateManyMock: vi.fn(),
    findFirstMock: vi.fn(),
    findUniqueMock: vi.fn(),
    mediaUpdateManyMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
  }));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { updateMany: updateManyMock, findFirst: findFirstMock, findUnique: findUniqueMock },
    mediaItem: { updateMany: mediaUpdateManyMock },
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
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of [getWorkspaceContextMock, updateManyMock, findFirstMock, findUniqueMock, mediaUpdateManyMock, checkRateLimitMock]) {
    mock.mockReset();
  }
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  updateManyMock.mockResolvedValue({ count: 1 });
  findUniqueMock.mockResolvedValue({ mediaItemId: "media-1", media: [] });
  mediaUpdateManyMock.mockResolvedValue({ count: 1 });
});

/** The calls that mark a file out of auto-fill (the retention stamp writes lastUsedAt instead). */
const markCalls = () =>
  mediaUpdateManyMock.mock.calls.filter(([args]) => "autoFillSkippedAt" in (args.data as Record<string, unknown>));

describe("cancelling an auto-filled post", () => {
  it("marks its file out of later weeks, scoped to the workspace", async () => {
    findFirstMock.mockResolvedValue(job({ autoFillRunId: "run-1" }));
    const res = await POST(req, ctx);
    expect(res.status).toBe(200);
    expect(markCalls()).toEqual([
      [{ where: { id: "media-1", workspaceId: "ws-1", autoFillSkippedAt: null }, data: { autoFillSkippedAt: expect.any(Date) } }],
    ]);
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
