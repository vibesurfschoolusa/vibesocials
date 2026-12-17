import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../../__test-helpers__/workspaceContextMock";

const { findFirstMock, upsertMock, executeRawMock, transactionMock, getWorkspaceContextMock, checkRateLimitMock } =
  vi.hoisted(() => ({
    findFirstMock: vi.fn(),
    upsertMock: vi.fn(),
    executeRawMock: vi.fn(),
    transactionMock: vi.fn(),
    getWorkspaceContextMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
  }));

vi.mock("@/lib/db", () => ({
  prisma: { $transaction: transactionMock },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));

import { PUT } from "./route";

const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U";

function request(body: unknown) {
  return new Request("http://localhost/api/media/media-1/frames", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function call(body: unknown, id = "media-1") {
  return PUT(request(body), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  for (const mock of [findFirstMock, upsertMock, executeRawMock, transactionMock, getWorkspaceContextMock, checkRateLimitMock]) {
    mock.mockReset();
  }
  transactionMock.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback({
      $executeRaw: executeRawMock,
      mediaItem: { findFirst: findFirstMock },
      mediaVideoFrames: { upsert: upsertMock },
    }),
  );
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  findFirstMock.mockResolvedValue({ id: "media-1", mimeType: "video/mp4" });
  upsertMock.mockResolvedValue({});
});

describe("PUT /api/media/[id]/frames", () => {
  it("answers 401 when signed out", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: 5 });
    expect(response.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("looks the file up inside the caller's workspace and answers 404 for another's", async () => {
    findFirstMock.mockResolvedValue(null);
    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: 5 });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "This file no longer exists." });
    expect(findFirstMock.mock.calls[0][0].where).toMatchObject({
      id: "media-1",
      workspaceId: "ws-1",
      deletedAt: null,
    });
    expect(upsertMock).not.toHaveBeenCalled();
  });

  // C1: the delete marks the file and removes its stills under this lock, so
  // stills written after a delete's read can't outlive the file.
  it("takes the file's row lock, then reads the file, then writes the stills, in one transaction", async () => {
    const order: string[] = [];
    executeRawMock.mockImplementation(async () => order.push("lock"));
    findFirstMock.mockImplementation(async () => {
      order.push("read");
      return { id: "media-1", mimeType: "video/mp4" };
    });
    upsertMock.mockImplementation(async () => order.push("write"));

    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: 5 });

    expect(response.status).toBe(200);
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["lock", "read", "write"]);
    const lockSql = (executeRawMock.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(lockSql).toContain('FROM "MediaItem"');
    expect(lockSql).toContain("FOR UPDATE");
    expect(executeRawMock.mock.calls[0].slice(1)).toEqual(["media-1", "ws-1"]);
  });

  it("answers 404 for a photo", async () => {
    findFirstMock.mockResolvedValue({ id: "media-1", mimeType: "image/png" });
    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: 5 });
    expect(response.status).toBe(404);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("saves the frames and the length", async () => {
    const response = await call({ workspaceId: "ws-1", frames: [JPEG, JPEG], durationSec: 12.5 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, autoFillFrames: "saved" });
    const arg = upsertMock.mock.calls[0][0];
    expect(arg.where).toEqual({ mediaItemId: "media-1" });
    expect(arg.create).toMatchObject({
      mediaItemId: "media-1",
      workspaceId: "ws-1",
      frames: [JPEG, JPEG],
      durationSec: 12.5,
      captureFailedAt: null,
    });
    expect(arg.update).toMatchObject({ frames: [JPEG, JPEG], durationSec: 12.5, captureFailedAt: null });
  });

  it("saves an unknown length as null", async () => {
    await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: null });
    expect(upsertMock.mock.calls[0][0].update.durationSec).toBeNull();
  });

  it("records a failed capture with a JSON null for the frames", async () => {
    const response = await call({ workspaceId: "ws-1", captureFailed: true });
    expect(await response.json()).toEqual({ ok: true, autoFillFrames: "failed" });
    const arg = upsertMock.mock.calls[0][0];
    expect(arg.update.frames).toBe(Prisma.DbNull);
    expect(arg.create.frames).toBe(Prisma.DbNull);
    expect(arg.update.captureFailedAt).toBeInstanceOf(Date);
  });

  it("refuses frames that are not small JPEG images", async () => {
    const response = await call({ workspaceId: "ws-1", frames: ["https://example.com/a.jpg"], durationSec: 5 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "frames must be at most 3 small JPEG images" });
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("refuses a missing or empty frames list", async () => {
    expect((await call({ workspaceId: "ws-1" })).status).toBe(400);
    expect((await call({ workspaceId: "ws-1", frames: [] })).status).toBe(400);
  });

  it("refuses a length that is not a number of seconds", async () => {
    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: "12" });
    expect(response.status).toBe(400);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("refuses a page drawn for another workspace", async () => {
    const response = await call({ workspaceId: "other", frames: [JPEG], durationSec: 5 });
    expect(response.status).toBe(409);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("counts 60 calls per 10 minutes and answers 429 beyond", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });
    const response = await call({ workspaceId: "ws-1", frames: [JPEG], durationSec: 5 });
    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith({
      userId: "user-1",
      route: "media/frames",
      limit: 60,
      windowMs: 10 * 60 * 1000,
    });
    expect(upsertMock).not.toHaveBeenCalled();
  });
});
