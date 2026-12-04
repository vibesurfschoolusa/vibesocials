import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30: Create says up front that TikTok refused the last post because
 * the account is public. It reads one row: the workspace's latest settled
 * TikTok result.
 */

type Row = {
  workspaceId: string;
  jobWorkspaceId: string;
  platform: string;
  status: "pending" | "success" | "failed";
  errorCode: string | null;
  updatedAt: Date;
};

const h = vi.hoisted(() => ({ rows: [] as Row[], findFirst: vi.fn(), tiktokReviewing: true }));

// A small stand-in for prisma.postJobResult.findFirst that applies the filter
// the helper sends, so the cases below test the query, not a canned answer.
vi.mock("@/lib/db", () => ({ prisma: { postJobResult: { findFirst: h.findFirst } } }));
// R88-A: the line is about TikTok's open review (lib/platformApproval.ts).
vi.mock("@/lib/platformApproval", () => ({
  appReviewOpen: (platform: string) => platform === "tiktok" && h.tiktokReviewing,
}));

import { lastTikTokPostRefusedForPublicAccount } from "./lastPublicAccountRefusal";

const NOW = Date.UTC(2026, 10, 28, 13, 0);
const DAY = 86_400_000;

function fakeFindFirst(args: {
  where: {
    workspaceId: string;
    postJob: { workspaceId: string };
    platform: string;
    status: { in: string[] };
    updatedAt: { gte: Date };
  };
  orderBy: { updatedAt: "desc" } | { updatedAt: "desc" }[];
  select: Record<string, true>;
}) {
  const w = args.where;
  const hits = h.rows
    .filter(
      (r) =>
        r.workspaceId === w.workspaceId &&
        r.jobWorkspaceId === w.postJob.workspaceId &&
        r.platform === w.platform &&
        w.status.in.includes(r.status) &&
        r.updatedAt.getTime() >= w.updatedAt.gte.getTime(),
    )
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const first = hits[0];
  return Promise.resolve(first ? { errorCode: first.errorCode } : null);
}

const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 12, minute));
const row = (over: Partial<Row>): Row => ({
  workspaceId: "ws-1",
  jobWorkspaceId: "ws-1",
  platform: "tiktok",
  status: "failed",
  errorCode: "TIKTOK_PUBLIC_ACCOUNT_NOT_ALLOWED",
  updatedAt: at(0),
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.rows = [];
  h.tiktokReviewing = true;
  h.findFirst.mockReset();
  h.findFirst.mockImplementation(fakeFindFirst);
});

afterEach(() => vi.useRealTimers());

describe("lastTikTokPostRefusedForPublicAccount", () => {
  it("a refusal older than 30 days no longer counts: false", async () => {
    h.rows = [row({ updatedAt: new Date(NOW - 31 * DAY) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
  });

  it("a refusal inside the 30 days: true", async () => {
    h.rows = [row({ updatedAt: new Date(NOW - 29 * DAY) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(true);
  });

  it("the latest settled TikTok result failed with the public-account code: true", async () => {
    h.rows = [row({ status: "success", errorCode: null, updatedAt: at(1) }), row({ updatedAt: at(5) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(true);
  });

  it("a later success after an earlier refusal: false", async () => {
    h.rows = [row({ updatedAt: at(1) }), row({ status: "success", errorCode: null, updatedAt: at(5) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
  });

  it("the latest failed with another code: false", async () => {
    h.rows = [row({ updatedAt: at(1) }), row({ errorCode: "TIKTOK_CREATOR_CANNOT_POST", updatedAt: at(5) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
  });

  it("no TikTok results: false", async () => {
    h.rows = [row({ platform: "youtube" })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
  });

  it("another workspace's refusal: false", async () => {
    h.rows = [row({ workspaceId: "ws-2", jobWorkspaceId: "ws-2" })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
  });

  it("pending results are ignored", async () => {
    h.rows = [row({ updatedAt: at(1) }), row({ status: "pending", errorCode: null, updatedAt: at(5) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(true);
  });

  it("one row, read on the [workspaceId, updatedAt] index and checked against the job's workspace", async () => {
    await lastTikTokPostRefusedForPublicAccount("ws-1");
    expect(h.findFirst).toHaveBeenCalledTimes(1);
    expect(h.findFirst.mock.calls[0][0]).toEqual({
      where: {
        workspaceId: "ws-1",
        postJob: { workspaceId: "ws-1" },
        platform: "tiktok",
        status: { in: ["success", "failed"] },
        updatedAt: { gte: new Date(NOW - 30 * DAY) },
      },
      orderBy: { updatedAt: "desc" },
      select: { errorCode: true },
      take: 1,
    });
  });
});

// R88-A: once TikTok approves the app, no refusal from before can bring the line back.
describe("lastTikTokPostRefusedForPublicAccount after TikTok approves the app", () => {
  it("TikTok no longer reviewing, a refusal yesterday: false, and nothing is read", async () => {
    h.tiktokReviewing = false;
    h.rows = [row({ updatedAt: new Date(NOW - DAY) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(false);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it("TikTok still reviewing, the same refusal: true, as today", async () => {
    h.rows = [row({ updatedAt: new Date(NOW - DAY) })];
    expect(await lastTikTokPostRefusedForPublicAccount("ws-1")).toBe(true);
  });
});
