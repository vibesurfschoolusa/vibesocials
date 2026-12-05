import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../__test-helpers__/workspaceContextMock";

/**
 * R105-A fix round 3: a post sent with a key (Add many: the row's id) is
 * created once. A second request with the key, from another tab, a duplicated
 * tab or after an answer that never came, creates nothing, uses no daily
 * allowance and answers "already created" with the post's ids. Two requests in
 * a race are settled by the unique index. Without a key, nothing changes.
 */

const h = vi.hoisted(() => ({
  context: vi.fn(),
  rateLimit: vi.fn(),
  createOnly: vi.fn(),
  createExisting: vi.fn(),
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  resultsFindMany: vi.fn(),
  send: vi.fn(),
  dailyLimit: vi.fn(),
  head: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.context }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: h.rateLimit }));
vi.mock("@vercel/blob", () => ({ head: h.head }));
vi.mock("@/lib/inngest", () => ({ inngest: { send: h.send } }));
vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { findFirst: h.findFirst, findUnique: h.findUnique },
    postJobResult: { findMany: h.resultsFindMany },
  },
}));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkDailyPostLimit: h.dailyLimit }));
vi.mock("@/server/jobs/posting", async () => ({
  ...(await vi.importActual<typeof import("@/server/jobs/posting")>("@/server/jobs/posting")),
  createPostJobOnly: h.createOnly,
  createPostJobForExistingMedia: h.createExisting,
  immediateStoryCanSend: vi.fn(async () => true),
}));

import { ALREADY_CREATED_MESSAGE, CLIENT_KEY_INVALID_MESSAGE } from "@/server/jobs/postClientKey";
import { POST } from "./route";

const FILE = "https://test.public.blob.vercel-storage.com/a.jpg";
const STORED = { status: "scheduled", scheduledFor: new Date("2026-12-06T09:00:00Z"), submittedForApprovalAt: null, approvedAt: null };

function request(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/posts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspaceId: "ws-1",
      blobUrl: FILE,
      filename: "a.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 100,
      baseCaption: "hi",
      targetPlatforms: ["x"],
      ...body,
    }),
  });
}

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.context.mockResolvedValue(makeWorkspaceContext());
  h.rateLimit.mockResolvedValue({ allowed: true });
  h.head.mockResolvedValue({ size: 100, contentType: "image/jpeg" });
  h.dailyLimit.mockResolvedValue(null);
  h.send.mockResolvedValue(undefined);
  h.createOnly.mockResolvedValue({ postJobId: "job-1", mediaItemId: "media-1", resultIds: [] });
  h.findUnique.mockResolvedValue({
    id: "job-1",
    userId: "user-1",
    workspaceId: "ws-1",
    mediaItemId: "media-1",
    status: "scheduled",
    scheduledFor: null,
    baseCaption: "hi",
    perPlatformOverrides: null,
    publishMetadata: null,
    createdAt: new Date("2026-12-05T00:00:00Z"),
    updatedAt: new Date("2026-12-05T00:00:00Z"),
  });
  h.resultsFindMany.mockResolvedValue([]);
  h.findFirst.mockResolvedValue(null);
});

describe("POST /api/posts with a client key", () => {
  it("a new key: the post is created with it", async () => {
    const response = await POST(request({ clientKey: "row-1", draft: true }));
    expect(response.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", clientKey: "row-1" }, select: expect.objectContaining({ id: true }) });
    expect(h.createOnly).toHaveBeenCalledWith(expect.objectContaining({ clientKey: "row-1", workspaceId: "ws-1" }));
    expect(await response.json()).not.toHaveProperty("alreadyCreated");
  });

  it("the same key again: nothing created, no allowance checked or used, no publish, the existing ids", async () => {
    h.findFirst.mockResolvedValueOnce({ id: "job-1", ...STORED }).mockResolvedValueOnce(null);
    const response = await POST(request({ clientKey: "row-1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      alreadyCreated: true,
      existing: { status: "scheduled", scheduledFor: "2026-12-06T09:00:00.000Z", awaitingApproval: false },
      postJob: { id: "job-1" },
      postJobId: "job-1",
      results: [],
      message: ALREADY_CREATED_MESSAGE,
    });
    expect(h.createOnly).not.toHaveBeenCalled();
    expect(h.createExisting).not.toHaveBeenCalled();
    expect(h.dailyLimit).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.head).not.toHaveBeenCalled();
  });

  it("a Feed and Story pair already created: both ids, and no half made again", async () => {
    h.findFirst.mockResolvedValueOnce({ id: "feed-1", ...STORED }).mockResolvedValueOnce({ id: "story-1" });
    const response = await POST(
      request({
        clientKey: "row-1",
        targetPlatforms: ["instagram"],
        instagramMetadata: { placement: "both" },
        draft: true,
      }),
    );
    expect(await response.json()).toMatchObject({ alreadyCreated: true, postJobId: "feed-1", storyPostJobId: "story-1" });
    expect(h.createOnly).not.toHaveBeenCalled();
  });

  it("two requests in a race: the unique index refuses the second, which answers already created", async () => {
    h.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "job-1", ...STORED })
      .mockResolvedValueOnce(null);
    h.createOnly.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" }),
    );
    const response = await POST(request({ clientKey: "row-1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alreadyCreated: true, postJobId: "job-1" });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a unique refusal with no post holding the key is the usual failure, not 'already created'", async () => {
    h.createOnly.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" }),
    );
    const response = await POST(request({ clientKey: "row-1" }));
    expect(response.status).toBe(500);
  });

  it("another workspace with the same key: looked up in its own workspace, so its post is created", async () => {
    h.context.mockResolvedValue(makeWorkspaceContext({ workspaceId: "ws-2" }));
    const response = await POST(request({ clientKey: "row-1", workspaceId: "ws-2", draft: true }));
    expect(response.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({ where: { workspaceId: "ws-2", clientKey: "row-1" }, select: expect.objectContaining({ id: true }) });
    expect(h.createOnly).toHaveBeenCalledWith(expect.objectContaining({ clientKey: "row-1", workspaceId: "ws-2" }));
  });

  it("no key: no lookup, created as today", async () => {
    const response = await POST(request({ draft: true }));
    expect(response.status).toBe(200);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.createOnly).toHaveBeenCalledWith(expect.not.objectContaining({ clientKey: expect.anything() }));
  });

  it("a key that isn't short safe characters is refused before anything", async () => {
    const response = await POST(request({ clientKey: "a/b c" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: CLIENT_KEY_INVALID_MESSAGE });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.createOnly).not.toHaveBeenCalled();
  });

  it("a Media item's post takes the key too", async () => {
    h.createExisting.mockResolvedValue({ postJobId: "job-1", mediaItemId: "media-1", resultIds: [] });
    await POST(request({ blobUrl: undefined, filename: undefined, mimeType: undefined, sizeBytes: undefined, mediaItemId: "media-1", clientKey: "row-2", draft: true }));
    expect(h.createExisting).toHaveBeenCalledWith(expect.objectContaining({ clientKey: "row-2" }));
  });

  // Fix round 4: a repeat is answered before the per-person rate limit, so it uses no try.
  it("the same key with the rate limit used up: already created, and no try used", async () => {
    h.rateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    h.findFirst.mockResolvedValueOnce({ id: "job-1", ...STORED }).mockResolvedValueOnce(null);
    const response = await POST(request({ clientKey: "row-1" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alreadyCreated: true, postJobId: "job-1" });
    expect(h.rateLimit).not.toHaveBeenCalled();
  });

  it("a new key still meets the rate limit", async () => {
    h.rateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    const response = await POST(request({ clientKey: "row-1" }));
    expect(response.status).toBe(429);
    expect(h.createOnly).not.toHaveBeenCalled();
  });
});
