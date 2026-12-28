import { beforeEach, describe, expect, it, vi } from "vitest";

const { aggregateMock, countMock, resultGroupByMock, connectionGroupByMock, connectionFindManyMock, rateLimitFindManyMock, notifyOperatorMock, queryRawMock, measurementMock } = vi.hoisted(() => ({
  queryRawMock: vi.fn(),
  connectionFindManyMock: vi.fn(),
  measurementMock: vi.fn(),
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
    // R124-T: findMany reads every saved sign-in, to count those the key can't open.
    socialConnection: { groupBy: connectionGroupByMock, findMany: connectionFindManyMock },
    // R92-E: yesterday's held and refused email counts.
    // R106-L: findUnique reads the sweep's storage measurement (storageCeiling.ts).
    rateLimitEntry: { findMany: rateLimitFindManyMock, findUnique: (...args: unknown[]) => measurementMock(...args) },
    // R105-B: the upload counters since the measurement (storageCeiling.ts).
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
  },
}));
// R118-AI: the pinned-versions line is real only where a test asks for it, so
// the other tests do not depend on how near today is to an end date.
const pinnedState = vi.hoisted(() => ({ real: false }));
vi.mock("@/lib/apiSunsets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/apiSunsets")>();
  return { ...actual, pinnedVersionLines: (now: Date) => (pinnedState.real ? actual.pinnedVersionLines(now) : []) };
});
// Only the send is mocked: the line cap and the scrub are the real ones.
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperator: notifyOperatorMock,
}));

import { platformLabel } from "@/lib/platforms";
import { scrubOperatorLine } from "@/server/notifications/operatorNotice";
import { SERVICE_DAILY_POST_LIMIT_CODE } from "@/lib/usageLimits";
import { STORAGE_MEASUREMENT_ROW_KEEP_MS } from "@/server/usage/storageCeiling";

import {
  OVERDUE_AFTER_MS,
  PLATFORM_FAILURE_SHARE,
  PLATFORM_FAILURES_MIN,
  RECONNECT_FLAGS_MIN,
  SELF_CHECK_STORAGE_READ_BOUND_MS,
  SELF_CHECK_WINDOW_MS,
  runSelfCheck,
  selfCheckLines,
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
  // Every saved sign-in opens (lib/db.ts reads one that can't as null).
  connectionFindManyMock.mockResolvedValue([{ platform: "linkedin", accessToken: "opened" }]);
  rateLimitFindManyMock.mockResolvedValue([]);
  storedTotal(100_000_000);
}

/** The service's stored total the storage read answers, in bytes (of the default 1 GB ceiling). */
function storedTotal(bytes: number, measuredAt: Date = new Date(NOW.getTime() - 60 * 60 * 1000)) {
  // The sweep's measurement (in KiB, its time in the expiry), and no uploads since.
  measurementMock.mockResolvedValue({
    count: Math.ceil(bytes / 1024),
    expiresAt: new Date(measuredAt.getTime() + STORAGE_MEASUREMENT_ROW_KEEP_MS),
  });
  queryRawMock.mockResolvedValue([{ kib: BigInt(0) }]);
}

const lines = () => notifyOperatorMock.mock.calls[0][2] as string[];

beforeEach(() => {
  aggregateMock.mockReset();
  countMock.mockReset();
  resultGroupByMock.mockReset();
  connectionGroupByMock.mockReset();
  connectionFindManyMock.mockReset();
  rateLimitFindManyMock.mockReset();
  queryRawMock.mockReset();
  measurementMock.mockReset();
  vi.unstubAllEnvs();
  // Production's settings: the (g) lines stay quiet unless a test changes one.
  vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
  vi.stubEnv("PINTEREST_API_ENV", "sandbox");
  vi.stubEnv("EMAIL_DAILY_LIMIT", "");
  notifyOperatorMock.mockReset();
  notifyOperatorMock.mockResolvedValue(true);
  pinnedState.real = false;
  quiet();
});

// R124-T: a saved sign-in TOKEN_ENCRYPTION_KEY can't open reads as null
// (lib/db.ts) and its connection shows Reconnect. Customers can't fix a
// changed key; the operator can, by putting the old value back.
describe("selfCheckLines - (i) saved sign-ins the key can't open", () => {
  it("reads only each connection's platform and access token", async () => {
    await selfCheckLines(NOW);
    expect(connectionFindManyMock).toHaveBeenCalledTimes(1);
    expect(connectionFindManyMock.mock.calls[0][0]).toEqual({ select: { platform: true, accessToken: true } });
  });

  it("every sign-in opens: no line", async () => {
    connectionFindManyMock.mockResolvedValue([
      { platform: "instagram", accessToken: "a" },
      { platform: "x", accessToken: "" },
    ]);
    expect(await selfCheckLines(NOW)).toEqual([]);
  });

  it("some can't be opened: one line with the count per platform, naming the key and what to do, no token", async () => {
    connectionFindManyMock.mockResolvedValue([
      { platform: "instagram", accessToken: null },
      { platform: "instagram", accessToken: null },
      { platform: "x", accessToken: null },
      { platform: "linkedin", accessToken: "still-opens" },
    ]);

    const found = await selfCheckLines(NOW);

    expect(found).toHaveLength(1);
    expect(found[0]).toBe(
      `TOKEN_ENCRYPTION_KEY can't open 3 sign-ins (${platformLabel("instagram")} 2, ${platformLabel("x")} 1): put the old key back, or each of these connections needs a Reconnect ("The token key changed or was lost").`,
    );
    expect(found[0]).not.toContain("still-opens");
    expect(scrubOperatorLine(found[0])).toBe(found[0]);
  });

  it("one: says sign-in", async () => {
    connectionFindManyMock.mockResolvedValue([{ platform: "tiktok", accessToken: null }]);
    expect((await selfCheckLines(NOW))[0]).toMatch(/^TOKEN_ENCRYPTION_KEY can't open 1 sign-in \(/);
  });
});

// R118-AI: a pinned API version or model that ends within 60 days is named
// every morning until it is changed.
describe("selfCheckLines - (h) pinned versions", () => {
  const OPENAI_ENDS = new Date("2027-01-14T00:00:00Z").getTime();
  const DAY = 24 * 60 * 60 * 1000;

  // Production's AI setup: OpenAI, every model left to the defaults.
  beforeEach(() => {
    vi.stubEnv("XAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("OPENAI_WRITING_MODEL", "");
    vi.stubEnv("OPENAI_TEXT_MODEL", "");
    vi.stubEnv("OPENAI_VISION_MODEL", "");
  });

  it("59 days before gpt-4o's end, with the defaults: no line", async () => {
    pinnedState.real = true;
    expect(await selfCheckLines(new Date(OPENAI_ENDS - 59 * DAY))).toEqual([]);
  });

  it("61 days before, with a setting that names gpt-4o-mini: no line", async () => {
    pinnedState.real = true;
    vi.stubEnv("OPENAI_TEXT_MODEL", "gpt-4o-mini");
    expect(await selfCheckLines(new Date(OPENAI_ENDS - 61 * DAY))).toEqual([]);
  });

  it("59 days before, with a setting that names gpt-4o-mini: one line naming it, the date and what to change", async () => {
    pinnedState.real = true;
    vi.stubEnv("OPENAI_TEXT_MODEL", "gpt-4o-mini");
    const found = await selfCheckLines(new Date(OPENAI_ENDS - 59 * DAY));
    expect(found).toEqual([expect.stringContaining("2027-01-14")]);
    expect(found[0]).toContain("gpt-4o-mini (OPENAI_TEXT_MODEL)");
    expect(found[0]).toContain("gpt-6-luna");
  });
});

// R115-C: a wrong setting is named, never silent.
describe("runSelfCheck - (g) settings", () => {
  it.each(["sandbx", "test"])("PINTEREST_API_ENV %j: the bad value and the two valid ones", async (value) => {
    vi.stubEnv("PINTEREST_API_ENV", value);
    await runSelfCheck(NOW);
    expect(lines()).toEqual([expect.stringContaining(`PINTEREST_API_ENV is "${value}"`)]);
    expect(lines()[0]).toContain(`"sandbox" or "live"`);
  });

  it.each(["", "live", "production"])("PINTEREST_API_ENV %j: no line", async (value) => {
    vi.stubEnv("PINTEREST_API_ENV", value);
    await runSelfCheck(NOW);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("NEXTAUTH_URL unset: the line says links do not open and what to set", async () => {
    vi.stubEnv("NEXTAUTH_URL", undefined);
    await runSelfCheck(NOW);
    expect(lines()).toEqual([expect.stringContaining("NEXTAUTH_URL is not set")]);
  });

  it("NEXTAUTH_URL not https: named", async () => {
    vi.stubEnv("NEXTAUTH_URL", "http://vibesocials.wtf");
    await runSelfCheck(NOW);
    expect(lines()).toEqual([expect.stringContaining(`NEXTAUTH_URL is "http://vibesocials.wtf"`)]);
  });

  it("NEXTAUTH_URL with a trailing space or slash: no line (links are trimmed)", async () => {
    for (const value of ["https://vibesocials.wtf ", "https://vibesocials.wtf/"]) {
      vi.stubEnv("NEXTAUTH_URL", value);
      await runSelfCheck(NOW);
    }
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });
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
    // R119: one line reads "1 thing", not "1 things".
    expect(notifyOperatorMock.mock.calls[0][1]).toBe("Daily self-check: 1 thing to look at");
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
      "Yesterday 7 routine emails (post successes, review alerts, uploads, new members, reports) were held to keep room for important ones, 1 important email was held at the limit, and 2 emails were refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT (now 100).",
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

// R105-B item 1: the daily self-check tells the operator when the service's
// file storage is at 70% of its ceiling, as its own notice kind.
describe("runSelfCheck and the service's file storage", () => {
  it("sends nothing about storage at 69%", async () => {
    storedTotal(690_000_000);
    await runSelfCheck(NOW);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("sends storage-high at 70%, with the total and the ceiling", async () => {
    storedTotal(700_000_000);
    const summary = await runSelfCheck(NOW);
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, subject, sent] = notifyOperatorMock.mock.calls[0] as [string, string, string[]];
    expect(kind).toBe("storage-high");
    expect(subject).toBe("File storage is at 70% of its ceiling");
    expect(sent.join(" ")).toContain("700 MB of the 1.0 GB ceiling");
    // The other lines are their own email; storage is not one of them.
    expect(summary).toEqual({ lines: 0, sent: false });
  });

  // Fix round 2: a job, not an upload: it waits several seconds for the total,
  // and reads it after its other lines.
  it(
    "still sends storage-high when the total takes longer than an upload's 1 s to read, read after the other lines",
    async () => {
      storedTotal(700_000_000);
      const answer = queryRawMock.getMockImplementation()!;
      queryRawMock.mockImplementation(async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return answer(...args);
      });

      await runSelfCheck(NOW);

      expect(notifyOperatorMock.mock.calls.map((call) => call[0])).toEqual(["storage-high"]);
      expect(SELF_CHECK_STORAGE_READ_BOUND_MS).toBeGreaterThanOrEqual(5_000);
      expect(aggregateMock.mock.invocationCallOrder[0]).toBeLessThan(queryRawMock.mock.invocationCallOrder[0]);
    },
    10_000,
  );

  // R106-L fix round 2: no measurement for over 48 hours, or none at all,
  // means uploads are not held back: the operator is told what to check.
  it("tells the operator when storage hasn't been measured for over 48 hours", async () => {
    storedTotal(100_000_000, new Date(NOW.getTime() - 49 * 60 * 60 * 1000));
    await runSelfCheck(NOW);
    expect(notifyOperatorMock.mock.calls.map((call) => call[0])).toEqual(["storage-unmeasured"]);
    expect(notifyOperatorMock.mock.calls[0][1]).toBe("File storage couldn't be measured since 2026-12-02 06:35 UTC");
    expect((notifyOperatorMock.mock.calls[0][2] as string[]).join(" ")).toContain("orphan-blob-sweep");
  });

  it("tells the operator when storage was never measured", async () => {
    measurementMock.mockResolvedValue(null);
    await runSelfCheck(NOW);
    expect(notifyOperatorMock.mock.calls.map((call) => call[0])).toEqual(["storage-unmeasured"]);
    expect(notifyOperatorMock.mock.calls[0][1]).toBe("File storage hasn't been measured yet");
  });

  it("measures against BLOB_STORAGE_LIMIT_BYTES when it is set", async () => {
    vi.stubEnv("BLOB_STORAGE_LIMIT_BYTES", "10000000000");
    storedTotal(700_000_000);
    await runSelfCheck(NOW);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("carries on with the other lines when the total can't be read", async () => {
    queryRawMock.mockRejectedValue(new Error("db down"));
    countMock.mockResolvedValue(2);
    const summary = await runSelfCheck(NOW);
    expect(summary).toEqual({ lines: 1, sent: true });
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock.mock.calls[0][0]).toBe("self-check");
  });
});
