import { beforeEach, describe, expect, it, vi } from "vitest";

const { aggregateMock, countMock, resultGroupByMock, connectionGroupByMock, notifyOperatorMock } = vi.hoisted(() => ({
  aggregateMock: vi.fn(),
  countMock: vi.fn(),
  resultGroupByMock: vi.fn(),
  connectionGroupByMock: vi.fn(),
  notifyOperatorMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { aggregate: aggregateMock, count: countMock },
    postJobResult: { groupBy: resultGroupByMock },
    socialConnection: { groupBy: connectionGroupByMock },
  },
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperator: notifyOperatorMock }));

import { platformLabel } from "@/lib/platforms";
import { SERVICE_DAILY_POST_LIMIT_CODE } from "@/lib/usageLimits";

import {
  OVERDUE_AFTER_MS,
  PLATFORM_FAILURE_SHARE,
  PLATFORM_FAILURES_MIN,
  RECONNECT_FLAGS_MIN,
  SELF_CHECK_WINDOW_MS,
  runSelfCheck,
} from "./selfCheck";

// R82-OP: one daily pass that emails the operator ONLY when something crossed
// a line, all of it in one email. Grouped queries, counts only.
const NOW = new Date("2026-12-04T07:35:00Z");
const SINCE = new Date(NOW.getTime() - SELF_CHECK_WINDOW_MS);

type ResultGroup = { platform: string; status: string; errorCode: string | null; _count: { _all: number } };
const group = (platform: string, status: string, errorCode: string | null, n: number): ResultGroup => ({
  platform,
  status,
  errorCode,
  _count: { _all: n },
});

function quiet() {
  aggregateMock.mockResolvedValue({ _count: { _all: 0 }, _min: { scheduledFor: null } });
  countMock.mockResolvedValue(0);
  // Healthy traffic: some failures, but under the lines.
  resultGroupByMock.mockResolvedValue([
    group("instagram", "published", null, 40),
    group("instagram", "failed", "IG_MEDIA_REJECTED", 4),
    group("x", "published", null, 2),
    group("x", "failed", "X_TWEET_FAILED", 2),
  ]);
  connectionGroupByMock.mockResolvedValue([{ platform: "linkedin", _count: { _all: 2 } }]);
}

const lines = () => notifyOperatorMock.mock.calls[0][2] as string[];

beforeEach(() => {
  aggregateMock.mockReset();
  countMock.mockReset();
  resultGroupByMock.mockReset();
  connectionGroupByMock.mockReset();
  notifyOperatorMock.mockReset();
  notifyOperatorMock.mockResolvedValue(true);
  quiet();
});

describe("runSelfCheck", () => {
  it("names its thresholds", () => {
    expect(OVERDUE_AFTER_MS).toBe(30 * 60_000);
    expect(PLATFORM_FAILURES_MIN).toBe(5);
    expect(PLATFORM_FAILURE_SHARE).toBe(0.5);
    expect(RECONNECT_FLAGS_MIN).toBe(3);
    expect(SELF_CHECK_WINDOW_MS).toBe(24 * 3_600_000);
  });

  it("nothing crossed: no email, and one cheap pass of four grouped queries", async () => {
    const summary = await runSelfCheck(NOW);

    expect(notifyOperatorMock).not.toHaveBeenCalled();
    expect(summary).toEqual({ lines: 0, sent: false });
    expect(aggregateMock).toHaveBeenCalledTimes(1);
    expect(countMock).toHaveBeenCalledTimes(1);
    expect(resultGroupByMock).toHaveBeenCalledTimes(1);
    expect(connectionGroupByMock).toHaveBeenCalledTimes(1);
    expect(aggregateMock.mock.calls[0][0].where).toMatchObject({
      status: "scheduled",
      scheduledFor: { lt: new Date(NOW.getTime() - OVERDUE_AFTER_MS) },
    });
    expect(resultGroupByMock.mock.calls[0][0]).toMatchObject({
      by: ["platform", "status", "errorCode"],
      where: { updatedAt: { gte: SINCE }, status: { in: ["published", "failed"] } },
    });
    expect(connectionGroupByMock.mock.calls[0][0]).toMatchObject({
      by: ["platform"],
      where: { needsReconnect: true, refreshFailedAt: { gte: SINCE } },
    });
    expect(countMock.mock.calls[0][0].where).toEqual({ gaveUpAt: { gte: SINCE } });
  });

  it("(a) overdue scheduled posts alone: one email with the count and the oldest", async () => {
    aggregateMock.mockResolvedValue({ _count: { _all: 7 }, _min: { scheduledFor: new Date("2026-12-04T05:00:00Z") } });

    await runSelfCheck(NOW);

    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock.mock.calls[0][0]).toBe("self-check");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("7 scheduled posts");
    expect(lines()[0]).toContain("2026-12-04 05:00 UTC");
  });

  it("(b) a platform with at least 5 failures AND at least half its attempts failed: one line by error code", async () => {
    resultGroupByMock.mockResolvedValue([
      group("instagram", "published", null, 40),
      group("instagram", "failed", "IG_MEDIA_REJECTED", 4),
      group("x", "published", null, 4),
      group("x", "failed", "X_CREDITS_EXHAUSTED", 5),
      group("x", "failed", "X_TWEET_FAILED", 1),
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("X");
    expect(lines()[0]).toContain("6 of 10");
    expect(lines()[0]).toContain("X_CREDITS_EXHAUSTED 5");
    expect(lines()[0]).toContain("X_TWEET_FAILED 1");
    expect(lines()[0]).not.toContain("Instagram");
  });

  it("(b) the service's own daily limit is not a platform failure", async () => {
    resultGroupByMock.mockResolvedValue([group("x", "failed", SERVICE_DAILY_POST_LIMIT_CODE, 9)]);

    await runSelfCheck(NOW);

    expect(lines().join(" ")).not.toMatch(/X failed/);
  });

  it("(c) 3 or more connections of one platform flagged for reconnect: one line", async () => {
    connectionGroupByMock.mockResolvedValue([
      { platform: "linkedin", _count: { _all: 2 } },
      { platform: "facebook", _count: { _all: 3 } },
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain(`${platformLabel("facebook")}: 3`);
    expect(lines()[0]).not.toContain(platformLabel("linkedin"));
  });

  it("(d) posts given up in the last 24 hours: one line", async () => {
    countMock.mockResolvedValue(4);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("4 scheduled posts were given up");
  });

  it("(e) refusals by the service's daily limit in the last 24 hours: one line", async () => {
    resultGroupByMock.mockResolvedValue([group("instagram", "failed", SERVICE_DAILY_POST_LIMIT_CODE, 3)]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("3 platform posts were refused by the service's daily limit");
  });

  it("all of them: one email with five lines", async () => {
    aggregateMock.mockResolvedValue({ _count: { _all: 2 }, _min: { scheduledFor: new Date("2026-12-04T06:00:00Z") } });
    countMock.mockResolvedValue(1);
    resultGroupByMock.mockResolvedValue([
      group("tiktok", "failed", "TIKTOK_FORBIDDEN", 8),
      group("tiktok", "failed", SERVICE_DAILY_POST_LIMIT_CODE, 2),
    ]);
    connectionGroupByMock.mockResolvedValue([{ platform: "youtube", _count: { _all: 5 } }]);

    const summary = await runSelfCheck(NOW);

    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    expect(lines()).toHaveLength(5);
    expect(summary).toEqual({ lines: 5, sent: true });
    expect(lines().join(" ")).not.toMatch(/@/);
  });
});
