import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../__test-helpers__/workspaceContextMock";

/**
 * R105-A fix round 3: registering a file this workspace already registered
 * returns its Media item instead of a second row (deleting one of two rows for
 * one file would remove the other's file). A lookup, not a unique index:
 * older data may hold such pairs.
 */

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  create: vi.fn(),
  context: vi.fn(),
  head: vi.fn(),
  rateLimit: vi.fn(),
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: h.rateLimit }));
vi.mock("@vercel/blob", () => ({ head: h.head }));
vi.mock("@/lib/db", () => ({ prisma: { mediaItem: { findFirst: h.findFirst, create: h.create } } }));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.context }));

import { POST } from "./route";

const FILE = "https://test.public.blob.vercel-storage.com/a.jpg";
const row = (id: string) => ({
  id,
  userId: "user-1",
  workspaceId: "ws-1",
  storageLocation: FILE,
  originalFilename: "a.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 100,
  baseCaption: "",
  perPlatformOverrides: null,
  metadata: null,
  altText: null,
  createdAt: new Date("2026-12-05T00:00:00Z"),
  deletedAt: null,
  lastUsedAt: null,
});
const register = () =>
  POST(
    new Request("http://localhost/api/media", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-1", blobUrl: FILE, filename: "a.jpg" }),
    }),
  );

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.context.mockResolvedValue(makeWorkspaceContext());
  h.rateLimit.mockResolvedValue({ allowed: true });
  h.head.mockResolvedValue({ size: 100, contentType: "image/jpeg" });
  h.create.mockResolvedValue(row("media-new"));
});

describe("POST /api/media: one row per file", () => {
  it("a file not registered yet: a new row", async () => {
    h.findFirst.mockResolvedValue(null);
    const response = await register();
    expect(response.status).toBe(201);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", storageLocation: FILE, deletedAt: null },
      orderBy: { createdAt: "asc" },
    });
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it("the same address again: the existing item, no second row", async () => {
    h.findFirst.mockResolvedValue(row("media-old"));
    const response = await register();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mediaItem: { id: "media-old" } });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.head).not.toHaveBeenCalled();
  });
});
