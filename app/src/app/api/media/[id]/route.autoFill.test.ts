import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

const { findFirstMock, updateManyMock, getWorkspaceContextMock, checkRateLimitMock } = vi.hoisted(() => ({
  findFirstMock: vi.fn(),
  updateManyMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { mediaItem: { findFirst: findFirstMock, updateMany: updateManyMock } },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));

import { PATCH } from "./route";

function call(body: unknown, id = "media-1") {
  const request = new NextRequest(`http://localhost/api/media/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return PATCH(request, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  for (const mock of [findFirstMock, updateManyMock, getWorkspaceContextMock, checkRateLimitMock]) mock.mockReset();
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  findFirstMock.mockResolvedValue({ id: "media-1" });
  updateManyMock.mockResolvedValue({ count: 1 });
});

describe("PATCH /api/media/[id] (not for auto-fill)", () => {
  it("answers 401 when signed out", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: true });
    expect(response.status).toBe(401);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("lets any member mark a file and rate-limits the route", async () => {
    getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ role: "member" }));
    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, leftOutOfAutoFill: true });
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ route: "media/auto-fill-mark", limit: 30, windowMs: 10 * 60 * 1000 }),
    );
  });

  it("answers 404 for a file of another workspace or a deleted one", async () => {
    findFirstMock.mockResolvedValue(null);
    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: true });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "This file no longer exists." });
    expect(findFirstMock.mock.calls[0][0].where).toMatchObject({ id: "media-1", workspaceId: "ws-1", deletedAt: null });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it.each([{}, { leaveOutOfAutoFill: "true" }, { leaveOutOfAutoFill: 1 }])("answers 400 for %j", async (extra) => {
    const response = await call({ workspaceId: "ws-1", ...extra });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Send leaveOutOfAutoFill as true or false." });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a page showing another workspace", async () => {
    const response = await call({ workspaceId: "ws-other", leaveOutOfAutoFill: true });
    expect(response.status).toBe(409);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("sets the mark only when it is not set yet, then clears it", async () => {
    await call({ workspaceId: "ws-1", leaveOutOfAutoFill: true });
    expect(updateManyMock).toHaveBeenLastCalledWith({
      where: { id: "media-1", workspaceId: "ws-1", deletedAt: null, autoFillSkippedAt: null },
      data: { autoFillSkippedAt: expect.any(Date) },
    });

    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: false });
    expect(await response.json()).toEqual({ ok: true, leftOutOfAutoFill: false });
    expect(updateManyMock).toHaveBeenLastCalledWith({
      where: { id: "media-1", workspaceId: "ws-1", deletedAt: null },
      data: { autoFillSkippedAt: null },
    });
  });
});

// Red team follow-up 2026-12-24: a file taken back in is posted by auto-fill with
// no approval, so with approval on only an owner may take one back.
describe("PATCH /api/media/[id] - clearing the mark with approval on", () => {
  const as = (role: "owner" | "member", requireApproval: boolean) => {
    const base = makeWorkspaceContext({ role });
    getWorkspaceContextMock.mockResolvedValue({ ...base, workspace: { ...base.workspace, requireApproval } });
  };

  it("refuses a member, writing nothing", async () => {
    as("member", true);
    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: false });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "OWNER_ONLY",
      error: "Posts here need an owner's approval, so only an owner can take a file back into auto-fill. Ask an owner to use Undo.",
    });
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a member still sets the mark", "member", true, true],
    ["an owner clears it", "owner", true, false],
    ["a member clears it with approval off", "member", false, false],
  ] as const)("%s", async (_what, role, requireApproval, leaveOut) => {
    as(role, requireApproval);
    const response = await call({ workspaceId: "ws-1", leaveOutOfAutoFill: leaveOut });
    expect(response.status).toBe(200);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
  });
});
