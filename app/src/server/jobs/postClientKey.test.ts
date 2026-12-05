import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R105-A fix round 3: a page's key for a post (Add many sends each row's id),
 * so asking twice creates one post. The key is read, a post holding it is
 * found, and the unique index's refusal is told apart from any other.
 */

const { findFirstMock } = vi.hoisted(() => ({ findFirstMock: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { postJob: { findFirst: findFirstMock } } }));

import {
  ALREADY_CREATED_MESSAGE,
  alreadyCreatedBody,
  findPostByClientKey,
  isClientKeyConflict,
  parseClientKey,
} from "./postClientKey";

beforeEach(() => findFirstMock.mockReset());

describe("parseClientKey", () => {
  it("absent or null: no key", () => {
    expect(parseClientKey(undefined)).toEqual({ ok: true, key: null });
    expect(parseClientKey(null)).toEqual({ ok: true, key: null });
  });

  it("a short key of safe characters is taken", () => {
    expect(parseClientKey("1733400000000-abc123de")).toEqual({ ok: true, key: "1733400000000-abc123de" });
    expect(parseClientKey("A_b-9")).toEqual({ ok: true, key: "A_b-9" });
  });

  it("anything else is refused", () => {
    for (const bad of ["", " ", "a b", "a/b", "é", "x".repeat(65), 12, {}, ["a"]]) {
      expect(parseClientKey(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("findPostByClientKey", () => {
  const SELECT = { id: true, status: true, scheduledFor: true, submittedForApprovalAt: true, approvedAt: true };
  const stored = (over: Record<string, unknown> = {}) => ({
    id: "feed-1",
    status: "scheduled",
    scheduledFor: new Date("2026-12-06T09:00:00Z"),
    submittedForApprovalAt: null,
    approvedAt: null,
    ...over,
  });

  it("finds the post of this workspace holding the key, its Story half, and what it is now", async () => {
    findFirstMock.mockResolvedValueOnce(stored()).mockResolvedValueOnce({ id: "story-1" });
    expect(await findPostByClientKey("ws-1", "key-1")).toEqual({
      postJobId: "feed-1",
      storyPostJobId: "story-1",
      existing: { status: "scheduled", scheduledFor: "2026-12-06T09:00:00.000Z", awaitingApproval: false },
    });
    expect(findFirstMock).toHaveBeenNthCalledWith(1, { where: { workspaceId: "ws-1", clientKey: "key-1" }, select: SELECT });
    expect(findFirstMock).toHaveBeenNthCalledWith(2, { where: { storyOfPostJobId: "feed-1" }, select: { id: true } });
  });

  it("a draft held for approval says so; a draft has no time", async () => {
    findFirstMock
      .mockResolvedValueOnce(stored({ status: "draft", scheduledFor: null, submittedForApprovalAt: new Date() }))
      .mockResolvedValueOnce(null);
    expect((await findPostByClientKey("ws-1", "key-1"))?.existing).toEqual({
      status: "draft",
      scheduledFor: null,
      awaitingApproval: true,
    });
  });

  it("no post: null", async () => {
    findFirstMock.mockResolvedValueOnce(null);
    expect(await findPostByClientKey("ws-1", "key-1")).toBeNull();
  });

  it("a post without a Story half: no Story id", async () => {
    findFirstMock.mockResolvedValueOnce(stored({ status: "completed", scheduledFor: null })).mockResolvedValueOnce(null);
    expect(await findPostByClientKey("ws-1", "key-1")).toEqual({
      postJobId: "feed-1",
      existing: { status: "completed", scheduledFor: null, awaitingApproval: false },
    });
  });
});

describe("isClientKeyConflict", () => {
  // The route confirms by looking the key up, so any unique refusal counts here.
  const conflict = (code: string) =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code, clientVersion: "test" });

  it("a unique refusal", () => {
    expect(isClientKeyConflict(conflict("P2002"))).toBe(true);
  });

  it("anything else is not", () => {
    expect(isClientKeyConflict(conflict("P2025"))).toBe(false);
    expect(isClientKeyConflict(new Error("P2002"))).toBe(false);
    expect(isClientKeyConflict(null)).toBe(false);
  });
});

describe("the answer", () => {
  it("says the post was already created, with its ids", () => {
    const existing = { status: "scheduled" as const, scheduledFor: "2026-12-06T09:00:00.000Z", awaitingApproval: false };
    expect(alreadyCreatedBody({ postJobId: "feed-1", storyPostJobId: "story-1", existing })).toEqual({
      alreadyCreated: true,
      existing,
      postJob: { id: "feed-1" },
      postJobId: "feed-1",
      storyPostJobId: "story-1",
      results: [],
      message: ALREADY_CREATED_MESSAGE,
    });
    expect(ALREADY_CREATED_MESSAGE).toBe("This post was already created, so nothing new was made. Open the Queue to see it.");
  });
});
