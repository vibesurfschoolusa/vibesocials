import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "@/app/api/__test-helpers__/workspaceContextMock";

/**
 * R20, end to end: an owner cancels an auto-filled post in the Queue (the file
 * is marked "not for auto-fill"), then presses Undo in Media. The file must be
 * back in the next run's pool. The cancel route, the Media PATCH route and
 * loadAutoFillPool run for real against a small in-memory database that
 * answers the where shapes they use; no real database is reached.
 */

type Row = Record<string, unknown>;

const store = vi.hoisted(() => ({ media: [] as Row[], posts: [] as Row[] }));
const { getWorkspaceContextMock } = vi.hoisted(() => ({ getWorkspaceContextMock: vi.fn() }));

/** Whether a row matches a where of the shapes these routes send. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Row[]).some((branch) => matches(row, branch));
    const value = row[key];
    if (condition === null || typeof condition !== "object" || condition instanceof Date) return value === condition;
    const c = condition as Row;
    if ("in" in c) return (c.in as unknown[]).includes(value);
    if ("not" in c) return value !== c.not;
    if ("gte" in c) return value instanceof Date && value.getTime() >= (c.gte as Date).getTime();
    if ("startsWith" in c) return typeof value === "string" && value.startsWith(c.startsWith as string);
    throw new Error(`The test database does not answer ${key}: ${JSON.stringify(condition)}`);
  });
}

function updateMany(rows: Row[], args: { where: Row; data: Row }): { count: number } {
  const hit = rows.filter((row) => matches(row, args.where));
  for (const row of hit) Object.assign(row, args.data);
  return { count: hit.length };
}

vi.mock("@/lib/db", () => {
  const db = {
    mediaItem: {
      findFirst: async ({ where }: { where: Row }) => store.media.find((row) => matches(row, where)) ?? null,
      findMany: async ({ where }: { where: Row }) =>
        store.media.filter((row) => matches(row, where)).map((row) => ({ ...row, videoFrames: null })),
      updateMany: async (args: { where: Row; data: Row }) => updateMany(store.media, args),
    },
    postJob: {
      findFirst: async ({ where }: { where: Row }) => store.posts.find((row) => matches(row, where)) ?? null,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const post = store.posts.find((row) => row.id === where.id);
        return post ? { mediaItemId: post.mediaItemId, media: [] } : null;
      },
      updateMany: async (args: { where: Row; data: Row }) => updateMany(store.posts, args),
      count: async ({ where }: { where: Row }) => store.posts.filter((row) => matches(row, where)).length,
    },
    // No post with several photos here.
    postJobMedia: { count: async () => 0 },
    // Approval off: the pool takes every uploader's files.
    workspace: { findUnique: async () => ({ requireApproval: false, members: [] }) },
    $executeRaw: async () => 1,
    $transaction: async (callback: (tx: unknown) => unknown) => callback(db),
  };
  return { prisma: db };
});
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { PATCH } from "@/app/api/media/[id]/route";
import { POST as cancel } from "@/app/api/posts/[postJobId]/cancel/route";

import { loadAutoFillPool } from "./pool";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const BOOKED_AT = new Date("2026-12-10T14:05:00.000Z");

function cancelPost(postJobId: string) {
  const request = new NextRequest(`http://localhost/api/posts/${postJobId}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1" }),
  });
  return cancel(request, { params: Promise.resolve({ postJobId }) });
}

function undo(mediaItemId: string) {
  const request = new NextRequest(`http://localhost/api/media/${mediaItemId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1", leaveOutOfAutoFill: false }),
  });
  return PATCH(request, { params: Promise.resolve({ id: mediaItemId }) });
}

function post(id: string, over: Row = {}): Row {
  return {
    id,
    workspaceId: "ws-1",
    mediaItemId: "media-1",
    status: "scheduled",
    submittedForApprovalAt: null,
    approvedAt: null,
    storyOfPostJobId: null,
    autoFillRunId: "run-1",
    media: [],
    ...over,
  };
}

const poolIds = async () => (await loadAutoFillPool("ws-1", NOW)).map((file) => file.id);

beforeEach(() => {
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  store.media = [
    {
      id: "media-1",
      workspaceId: "ws-1",
      userId: "user-1",
      metadata: null,
      mimeType: "image/jpeg",
      storageLocation: "https://blob.example/media-1.jpg",
      sizeBytes: 1000,
      createdAt: new Date("2026-12-08T09:00:00.000Z"),
      deletedAt: null,
      // Booking the post stamped it.
      lastUsedAt: BOOKED_AT,
      autoFillSkippedAt: null,
      pictureWords: null,
    },
  ];
  store.posts = [post("job-1")];
});

describe("cancel an auto-filled post, then Undo in Media", () => {
  it("puts the file back in the auto-fill pool", async () => {
    expect(await poolIds()).toEqual([]);

    expect((await cancelPost("job-1")).status).toBe(200);
    expect(store.posts[0].status).toBe("cancelled");
    // Marked: it stays out until the Undo.
    expect(await poolIds()).toEqual([]);

    expect((await undo("media-1")).status).toBe(200);
    expect(await poolIds()).toEqual(["media-1"]);
  });

  it("a picture the app made never enters the pool, and isn't marked as left out", async () => {
    store.media[0].pictureWords = "Do I need my own board?";

    expect((await cancelPost("job-1")).status).toBe(200);

    expect(store.posts[0].status).toBe("cancelled");
    expect(store.media[0].autoFillSkippedAt).toBeNull();
    expect(store.media[0].lastUsedAt).toBeInstanceOf(Date);
    expect(await poolIds()).toEqual([]);
    store.media[0].lastUsedAt = null;
    expect(await poolIds()).toEqual([]);
  });

  it("keeps it out when a post a person made still uses the file", async () => {
    store.posts.push(post("job-2", { autoFillRunId: null }));

    await cancelPost("job-1");
    await undo("media-1");

    expect(await poolIds()).toEqual([]);
  });

  // The sweep counts a cancelled post a person made as posted; clearing the
  // file's last use would restart its 30 days from when it was uploaded.
  it("keeps the file's last use when a post a person made on it was cancelled earlier", async () => {
    store.posts.push(post("job-2", { autoFillRunId: null, status: "cancelled" }));

    await cancelPost("job-1");
    await undo("media-1");

    expect(store.media[0].lastUsedAt).toBeInstanceOf(Date);
    expect(await poolIds()).toEqual([]);
  });
});
