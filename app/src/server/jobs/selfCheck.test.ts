import { beforeEach, describe, expect, it, vi } from "vitest";

const { aggregateMock, countMock, resultGroupByMock, connectionGroupByMock, rateLimitFindManyMock, notifyOperatorMock } = vi.hoisted(() => ({
  aggregateMock: vi.fn(),
  countMock: vi.fn(),
  resultGroupByMock: vi.fn(),
  connectionGroupByMock: vi.fn(),
  rateLimitFindManyMock: vi.fn(),
  notifyOperatorMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { aggregate: aggregateMock, count: countMock },
    postJobResult: { groupBy: resultGroupByMock },
    socialConnection: { groupBy: connectionGroupByMock },
    // R92-E: yesterday's held and refused email counts.
    rateLimitEntry: { findMany: rateLimitFindManyMock },
  },
}));
// Only the send is mocked: the line cap and the scrub are the real ones.
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperator: notifyOperatorMock,
}));

import { platformLabel } from "@/lib/platforms";
import { scrubOperatorLine } from "@/server/notifications/operatorNotice";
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
    group("instagram", "success", null, 40),
    group("instagram", "failed", "IG_MEDIA_REJECTED", 4),
    group("x", "success", null, 2),
    group("x", "failed", "X_TWEET_FAILED", 2),
  ]);
  connectionGroupByMock.mockResolvedValue([{ platform: "linkedin", _count: { _all: 2 } }]);
  rateLimitFindManyMock.mockResolvedValue([]);
}

const lines = () => notifyOperatorMock.mock.calls[0][2] as string[];

beforeEach(() => {
  aggregateMock.mockReset();
  countMock.mockReset();
  resultGroupByMock.mockReset();
  connectionGroupByMock.mockReset();
  rateLimitFindManyMock.mockReset();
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
      where: { updatedAt: { gte: SINCE }, status: { in: ["success", "failed"] } },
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
      group("instagram", "success", null, 40),
      group("instagram", "failed", "IG_MEDIA_REJECTED", 4),
      group("x", "success", null, 4),
      group("x", "failed", "X_CREDITS_EXHAUSTED", 5),
      group("x", "failed", "X_TWEET_FAILED", 1),
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("X");
    expect(lines()[0]).toContain("failed 6 of 10");
    expect(lines()[0]).toContain("X_CREDITS_EXHAUSTED 5");
    expect(lines()[0]).toContain("X_TWEET_FAILED 1");
    expect(lines()[0]).not.toContain("Instagram");
  });

  it("(b) one line per platform, never cut: every failing platform is named, and a long code list counts the rest", async () => {
    const codes = ["A_ONE", "B_TWO", "C_THREE", "D_FOUR", "E_FIVE", "F_SIX", "G_SEVEN"];
    resultGroupByMock.mockResolvedValue([
      ...codes.map((code) => group("instagram", "failed", `INSTAGRAM_CAROUSEL_PROCESSING_ERROR_${code}`, 2)),
      group("tiktok", "failed", "TIKTOK_FORBIDDEN", 6),
      group("linkedin", "failed", "LINKEDIN_POST_FAILED", 7),
      group("pinterest", "failed", "PINTEREST_PIN_FAILED", 8),
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(4);
    for (const platform of ["instagram", "tiktok", "linkedin", "pinterest"] as const) {
      expect(lines().some((line) => line.startsWith(`${platformLabel(platform)} failed`))).toBe(true);
    }
    const instagram = lines().find((line) => line.startsWith(platformLabel("instagram")))!;
    expect(instagram).toMatch(/and \d more codes\)/);
    expect(instagram.length).toBeLessThanOrEqual(300);
  });

  // R83: a workspace's own limit, pause, ended plan or a single account to
  // reconnect is not the platform failing; counting it would blame our app.
  it.each([
    "X_MONTHLY_LIMIT",
    "YOUTUBE_WORKSPACE_DAILY_LIMIT",
    "WORKSPACE_DAILY_POST_LIMIT",
    "OWNER_DAILY_POST_LIMIT",
    "WORKSPACE_PAUSED",
    "PLAN_ENDED",
    "CONNECTION_GONE",
    "RECONNECT_REQUIRED",
    "LINKEDIN_RECONNECT_REQUIRED",
  ])("(b) %s is the workspace's own state, not a platform failure", async (code) => {
    resultGroupByMock.mockResolvedValue([group("x", "failed", code, 6), group("x", "completed", null, 4)]);

    await runSelfCheck(NOW);

    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("(b) the workspace's own codes leave the count, so the share is of what reached the platform", async () => {
    resultGroupByMock.mockResolvedValue([
      group("x", "failed", "X_MONTHLY_LIMIT", 40),
      group("x", "failed", "X_API_ERROR", 5),
      group("x", "completed", null, 5),
    ]);

    await runSelfCheck(NOW);

    expect(lines().join(" ")).toMatch(/X failed 5 of 10 posts/);
    expect(lines().join(" ")).not.toMatch(/X_MONTHLY_LIMIT/);
  });

  it("(b) the service's own daily limit is not a platform failure", async () => {
    resultGroupByMock.mockResolvedValue([group("x", "failed", SERVICE_DAILY_POST_LIMIT_CODE, 9)]);

    await runSelfCheck(NOW);

    expect(lines().join(" ")).not.toMatch(/X failed/);
    expect(lines()).toHaveLength(1);
  });

  it("(c) 3 or more connections of one platform flagged for reconnect: one line", async () => {
    connectionGroupByMock.mockResolvedValue([
      { platform: "linkedin", _count: { _all: 2 } },
      { platform: "facebook_page", _count: { _all: 3 } },
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain(`${platformLabel("facebook_page")}: 3`);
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

  // R92-E: emails held to keep room for important ones, or refused by Resend, yesterday (UTC).
  it("(f) yesterday's held routine emails and Resend refusals: one line", async () => {
    rateLimitFindManyMock.mockResolvedValue([
      { key: "emails-held:2026-12-03", count: 7 },
      { key: "emails-held-essential:2026-12-03", count: 1 },
      { key: "emails-refused:2026-12-03", count: 2 },
    ]);

    await runSelfCheck(NOW);

    expect(rateLimitFindManyMock.mock.calls[0][0].where).toEqual({
      key: { in: ["emails-held:2026-12-03", "emails-held-essential:2026-12-03", "emails-refused:2026-12-03"] },
    });
    expect(lines()).toEqual([
      "Yesterday 7 routine emails (post successes, review alerts, upload notices) were held to keep room for important ones, 1 important email was held because the day's limit was reached, and 2 emails were refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT.",
    ]);
    expect(scrubOperatorLine(lines()[0])).toBe(lines()[0]);
  });

  it("(f) no line when nothing was held or refused yesterday", async () => {
    rateLimitFindManyMock.mockResolvedValue([
      { key: "emails-held:2026-12-03", count: 0 },
      { key: "emails-refused:2026-12-03", count: 0 },
    ]);

    await runSelfCheck(NOW);

    expect(rateLimitFindManyMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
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

  it("(b) with the real line cap, a 3-platform many-code report keeps every platform, its codes, the count of the rest and the advice", async () => {
    const realCodes = [
      "INSTAGRAM_CAROUSEL_PROCESSING_ERROR",
      "INSTAGRAM_CONTAINER_FAILED",
      "INSTAGRAM_MEDIA_REJECTED",
      "INSTAGRAM_PUBLISH_FAILED",
      "INSTAGRAM_TOKEN_EXPIRED",
      "INSTAGRAM_VIDEO_PROCESSING",
      "INSTAGRAM_RATE_LIMITED",
      "INSTAGRAM_UNKNOWN",
      "INSTAGRAM_FETCH_FAILED",
    ];
    resultGroupByMock.mockResolvedValue([
      ...realCodes.map((code, i) => group("instagram", "failed", code, 20 - i)),
      ...realCodes.map((code, i) => group("facebook_page", "failed", code.replace("INSTAGRAM", "FACEBOOK_PAGE"), 20 - i)),
      ...realCodes.map((code, i) => group("linkedin", "failed", code.replace("INSTAGRAM", "LINKEDIN"), 20 - i)),
    ]);

    await runSelfCheck(NOW);

    expect(lines()).toHaveLength(3);
    for (const platform of ["instagram", "facebook_page", "linkedin"] as const) {
      const line = lines().find((entry) => entry.startsWith(`${platformLabel(platform)} failed`))!;
      expect(line).toBeDefined();
      // The email's own scrub and cut leave it whole.
      expect(scrubOperatorLine(line)).toBe(line);
      expect(line).toMatch(/, and \d+ more codes\)\. Check that platform's app, credits and API version\.$/);
      // At least four codes named on each line: the 200-character cap of before left room for one or two.
      expect(line.match(/[A-Z_]+ \d+/g)!.length).toBeGreaterThanOrEqual(4);
    }
  });
});
