import { beforeEach, describe, expect, it, vi } from "vitest";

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

const h = vi.hoisted(() => ({ rows: [] as Row[], findFirst: vi.fn() }));

// A small stand-in for prisma.postJobResult.findFirst that applies the filter
// the helper sends, so the cases below test the query, not a canned answer.
vi.mock("@/lib/db", () => ({ prisma: { postJobResult: { findFirst: h.findFirst } } }));

import { lastTikTokPostRefusedForPublicAccount } from "./lastPublicAccountRefusal";

function fakeFindFirst(args: {
  where: { workspaceId: string; postJob: { workspaceId: string }; platform: string; status: { in: string[] } };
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
        w.status.in.includes(r.status),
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
  h.rows = [];
  h.findFirst.mockReset();
  h.findFirst.mockImplementation(fakeFindFirst);
});

describe("lastTikTokPostRefusedForPublicAccount", () => {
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
      },
      orderBy: { updatedAt: "desc" },
      select: { errorCode: true },
    });
  });
});
