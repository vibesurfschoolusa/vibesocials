import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One page of the YouTube metrics sync (2026-11-01 scale audit, jobs): select
// the least-recently-checked results, group them per workspace connection,
// fetch 50 ids per videos.list call within a unit budget, upsert what was found
// and stamp every attempted result. vi.mock is hoisted above the imports: no
// database, YouTube API or token endpoint is reached.
const {
  selectMock,
  fetchBatchMock,
  findUniqueMock,
  upsertMock,
  updateManyMock,
  executeRawMock,
  refreshConnectionTokenMock,
  refreshGoogleTokenMock,
  connectionFindManyMock,
  connectionUpdateManyMock,
  connectionUpdateMock,
  unitsSpentMock,
  recordUnitsMock,
} = vi.hoisted(() => ({
  unitsSpentMock: vi.fn(),
  recordUnitsMock: vi.fn(),
  connectionFindManyMock: vi.fn(),
  connectionUpdateManyMock: vi.fn(),
  connectionUpdateMock: vi.fn(),
  selectMock: vi.fn(),
  fetchBatchMock: vi.fn(),
  findUniqueMock: vi.fn(),
  upsertMock: vi.fn(),
  updateManyMock: vi.fn(),
  executeRawMock: vi.fn(),
  refreshConnectionTokenMock: vi.fn(),
  refreshGoogleTokenMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: {
      findUnique: findUniqueMock,
      findMany: connectionFindManyMock,
      updateMany: connectionUpdateManyMock,
      update: connectionUpdateMock,
    },
    postMetric: { upsert: upsertMock },
    postJobResult: { updateMany: updateManyMock },
    $executeRaw: executeRawMock,
  },
}));
vi.mock("@/server/jobs/metricsScanner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/jobs/metricsScanner")>()),
  selectYouTubeMetricEligibleResults: selectMock,
}));
vi.mock("@/server/platforms/youtubeMetrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/youtubeMetrics")>()),
  fetchYouTubeVideoStatisticsBatch: fetchBatchMock,
}));
// R115-Y: the day's units are counted in the quota store (youtubeQuota.test.ts).
vi.mock("@/server/platforms/youtubeQuota", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/youtubeQuota")>()),
  youtubeNumbersUnitsSpent: unitsSpentMock,
  recordYouTubeUnits: recordUnitsMock,
}));
// The lock helper has its own suite (connectionRefresh.test.ts).
vi.mock("@/server/platforms/connectionRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionRefresh")>()),
  refreshConnectionToken: refreshConnectionTokenMock,
}));
// The early-refresh check and fallback stay real (googleTokens.ts).
vi.mock("@/server/platforms/googleTokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/googleTokens")>()),
  refreshGoogleToken: refreshGoogleTokenMock,
}));

import { logger } from "@/lib/logger";
import { METRICS_PAGE_SIZE, METRICS_UNITS_PER_PACIFIC_DAY } from "@/server/jobs/metricsScanner";
import {
  METRICS_PAGE_BUDGET_MS,
  refreshYouTubeChannelTitles,
  syncYouTubeMetricsPage,
} from "@/server/jobs/youtubeMetricsSync";

const NOW = new Date("2026-11-02T13:00:00.000Z");
const FUTURE = new Date("2099-01-01T00:00:00.000Z");

type Eligible = {
  resultId: string;
  userId: string;
  workspaceId: string;
  platform: "youtube";
  externalPostId: string;
  socialConnectionId: string | null;
};

/** `count` eligible results of one workspace, ids `<ws>-v0` ... */
function results(workspaceId: string, count: number): Eligible[] {
  return Array.from({ length: count }, (_, i) => ({
    resultId: `r-${workspaceId}-${i}`,
    userId: `poster-${workspaceId}`,
    workspaceId,
    platform: "youtube" as const,
    externalPostId: `${workspaceId}-v${i}`,
    socialConnectionId: `conn-${workspaceId}`,
  }));
}

/** A found video with the given counts, as the batch fetch returns it. */
const found = (id: string, stats = { views: 10, likes: 2, comments: 1 }) => ({
  stats,
  raw: { id, statistics: { viewCount: String(stats.views) } },
});

/** Batch fetch where every requested id exists. */
function everyIdFound() {
  fetchBatchMock.mockImplementation(async (ids: string[]) => ({
    ok: true,
    byId: new Map(ids.map((id) => [id, found(id)])),
  }));
}

/** A usable connection per workspace: token `token-<ws>`, connected by `connector-<ws>`. */
function connectionsFor() {
  findUniqueMock.mockImplementation(async ({ where }: { where: { workspaceId_platform: { workspaceId: string } } }) => {
    const ws = where.workspaceId_platform.workspaceId;
    return {
      id: `conn-${ws}`,
      userId: `connector-${ws}`,
      platform: "youtube",
      accessToken: `token-${ws}`,
      refreshToken: `refresh-${ws}`,
      expiresAt: FUTURE,
      needsReconnect: false,
    };
  });
}

/**
 * The stamp is ONE raw `UPDATE ... WHERE id = ANY(...)` (tagged template: the
 * mock receives (strings, now, ids)), not `updateMany`: Prisma's `@updatedAt`
 * would bump PostJobResult.updatedAt on every hourly stamp, and publish-health
 * (/api/insights/publish-health) reads that column as "when the result finished".
 */
const stampedIds = (): string[] => executeRawMock.mock.calls.flatMap((call) => call[2] as string[]);
const idsPerCall = () => fetchBatchMock.mock.calls.map((call) => (call[0] as string[]).length);

beforeEach(() => {
  for (const mock of [
    selectMock,
    fetchBatchMock,
    findUniqueMock,
    upsertMock,
    updateManyMock,
    executeRawMock,
    refreshConnectionTokenMock,
    refreshGoogleTokenMock,
    connectionFindManyMock,
    connectionUpdateManyMock,
    connectionUpdateMock,
    unitsSpentMock,
    recordUnitsMock,
  ]) {
    mock.mockReset();
  }
  unitsSpentMock.mockResolvedValue(0);
  recordUnitsMock.mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  connectionsFor();
  everyIdFound();
  upsertMock.mockResolvedValue({});
  executeRawMock.mockResolvedValue(0);
  // Pass-through lock: the refresher runs on the snapshot.
  refreshConnectionTokenMock.mockImplementation(
    (snapshot: unknown, refresh: (current: unknown) => Promise<unknown>) => refresh(snapshot),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("syncYouTubeMetricsPage — batching and stamping", () => {
  // Workspace A has 70 results and B has 50, interleaved the way a staleness
  // order mixes them.
  const interleaved = () => {
    const a = results("A", 70);
    const b = results("B", 50);
    const mixed: Eligible[] = [];
    for (let i = 0; i < 70; i++) {
      mixed.push(a[i]);
      if (i < 50) mixed.push(b[i]);
    }
    return mixed;
  };

  it("selects one page of METRICS_PAGE_SIZE results as of `now`", async () => {
    selectMock.mockResolvedValue([]);

    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(selectMock).toHaveBeenCalledWith(METRICS_PAGE_SIZE, NOW, { includeOlder: false });
  });

  it("R77-Y: counts the attempted videos older than the 60-day cap", async () => {
    const eligible = results("A", 3).map((item, i) => ({ ...item, older: i < 2 }));
    selectMock.mockResolvedValue(eligible);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW, includeOlder: true });

    expect(page).toMatchObject({ attempted: 3, older: 2 });
  });

  it("R77-Y: the daily run's page asks for older videos too", async () => {
    selectMock.mockResolvedValue([]);

    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW, includeOlder: true });

    expect(selectMock).toHaveBeenCalledWith(METRICS_PAGE_SIZE, NOW, { includeOlder: true });
  });

  it("120 results of two workspaces: 3 calls (50, 20, 50), 3 units, one stamp of all 120 ids, one upsert per found video", async () => {
    const eligible = interleaved();
    selectMock.mockResolvedValue(eligible);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(idsPerCall()).toEqual([50, 20, 50]);
    // Each workspace's ids are fetched with ITS connection's token.
    expect(fetchBatchMock.mock.calls.map((call) => call[1])).toEqual(["token-A", "token-A", "token-B"]);
    expect(page).toEqual({ attempted: 120, updated: 120, notFound: 0, errors: 0, unitsUsed: 3, stop: false, older: 0 });
    expect(upsertMock).toHaveBeenCalledTimes(120);

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    const [strings, stamp, ids] = executeRawMock.mock.calls[0] as [string[], Date, string[]];
    expect(stamp).toBe(NOW);
    expect([...ids].sort()).toEqual(eligible.map((item) => item.resultId).sort());
    // Only metricsCheckedAt is written: a check must not look like the result
    // "finishing" again to publish-health, which reads PostJobResult.updatedAt.
    const sql = strings.join("?");
    expect(sql).toContain('UPDATE "PostJobResult"');
    expect(sql).toContain(`SET "metricsCheckedAt" = (?::timestamptz AT TIME ZONE 'UTC')`);
    expect(sql).not.toContain("updatedAt");
    // Scoped to the attempted ids: without this clause a regression would stamp
    // the whole table.
    expect(sql).toContain('WHERE "id" = ANY(?::text[])');
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("upserts on (platform, externalPostId), stamped with the connector, the workspace, the result link and null shares", async () => {
    selectMock.mockResolvedValue(results("A", 1));
    fetchBatchMock.mockResolvedValue({
      ok: true,
      byId: new Map([["A-v0", found("A-v0", { views: 10, likes: 2, comments: 1 })]]),
    });

    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    const raw = { id: "A-v0", statistics: { viewCount: "10" } };
    expect(upsertMock).toHaveBeenCalledWith({
      where: { platform_externalPostId: { platform: "youtube", externalPostId: "A-v0" } },
      create: {
        userId: "connector-A",
        workspaceId: "A",
        platform: "youtube",
        externalPostId: "A-v0",
        postJobResultId: "r-A-0",
        views: 10,
        likes: 2,
        comments: 1,
        shares: null,
        raw,
        fetchedAt: NOW,
      },
      update: {
        userId: "connector-A",
        postJobResultId: "r-A-0",
        views: 10,
        likes: 2,
        comments: 1,
        shares: null,
        raw,
        fetchedAt: NOW,
      },
    });
  });

  it("a found video whose statistics are all null is not upserted (it would wipe a good snapshot), but is stamped", async () => {
    selectMock.mockResolvedValue(results("A", 2));
    fetchBatchMock.mockResolvedValue({
      ok: true,
      byId: new Map([
        ["A-v0", found("A-v0", { views: null as unknown as number, likes: null as unknown as number, comments: null as unknown as number })],
        ["A-v1", found("A-v1")],
      ]),
    });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(upsertMock.mock.calls[0][0].where.platform_externalPostId.externalPostId).toBe("A-v1");
    expect(page).toMatchObject({ attempted: 2, updated: 1, notFound: 1, errors: 0 });
    expect(stampedIds().sort()).toEqual(["r-A-0", "r-A-1"]);
  });

  it("an id missing from the response (deleted or private video) is not upserted but IS stamped, so it cannot starve the queue", async () => {
    selectMock.mockResolvedValue(results("A", 3));
    fetchBatchMock.mockResolvedValue({
      ok: true,
      byId: new Map([["A-v1", found("A-v1")]]),
    });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({ attempted: 3, updated: 1, notFound: 2, errors: 0, stop: false });
    expect(stampedIds().sort()).toEqual(["r-A-0", "r-A-1", "r-A-2"]);
  });

  it("an empty page attempts nothing, spends nothing and stamps nothing", async () => {
    selectMock.mockResolvedValue([]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(page).toEqual({ attempted: 0, updated: 0, notFound: 0, errors: 0, unitsUsed: 0, stop: false, older: 0 });
    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it("with no units left it does not even select a page", async () => {
    const page = await syncYouTubeMetricsPage({ unitsLeft: 0, now: NOW });

    expect(page).toEqual({ attempted: 0, updated: 0, notFound: 0, errors: 0, unitsUsed: 0, stop: false, older: 0 });
    expect(selectMock).not.toHaveBeenCalled();
    expect(fetchBatchMock).not.toHaveBeenCalled();
  });
});

describe("syncYouTubeMetricsPage — unit budget", () => {
  it("unitsLeft 2 makes 2 calls and stamps only the attempted ids", async () => {
    selectMock.mockResolvedValue([...results("A", 70), ...results("B", 50)]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 2, now: NOW });

    expect(idsPerCall()).toEqual([50, 20]);
    expect(page).toEqual({ attempted: 70, updated: 70, notFound: 0, errors: 0, unitsUsed: 2, stop: false, older: 0 });
    const stamped = stampedIds();
    expect(stamped).toHaveLength(70);
    expect(stamped.every((id) => id.startsWith("r-A-"))).toBe(true);
    expect(stamped.some((id) => id.startsWith("r-B-"))).toBe(false);
  });

  it("a workspace without a connection costs no unit, so the budget still reaches the next workspace", async () => {
    selectMock.mockResolvedValue([...results("GONE", 120), ...results("B", 50)]);
    findUniqueMock.mockImplementation(async ({ where }: { where: { workspaceId_platform: { workspaceId: string } } }) =>
      where.workspaceId_platform.workspaceId === "GONE"
        ? null
        : {
            id: "conn-B",
            userId: "connector-B",
            accessToken: "token-B",
            expiresAt: FUTURE,
            needsReconnect: false,
          },
    );

    const page = await syncYouTubeMetricsPage({ unitsLeft: 1, now: NOW });

    expect(idsPerCall()).toEqual([50]);
    expect(page.unitsUsed).toBe(1);
    expect(page.updated).toBe(50);
  });
});

// R115-Y item 2: the numbers job may spend only its share of YouTube's 10,000
// units a Pacific day, so covers and connects keep the rest.
describe("syncYouTubeMetricsPage — the Pacific day's share", () => {
  it("is 4,500 units: 10,000 less a cover (50) for each of the day's 100 uploads, less 500 for connects", () => {
    expect(METRICS_UNITS_PER_PACIFIC_DAY).toBe(4_500);
  });

  it("with the share spent, no call is made and nothing is selected", async () => {
    unitsSpentMock.mockResolvedValue(METRICS_UNITS_PER_PACIFIC_DAY);
    selectMock.mockResolvedValue(results("A", 70));

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(unitsSpentMock).toHaveBeenCalledWith(NOW);
    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(selectMock).not.toHaveBeenCalled();
    expect(page.unitsUsed).toBe(0);
    expect(recordUnitsMock).not.toHaveBeenCalled();
  });

  it("one unit of the share left: one call, though the run could spend more, and that unit is recorded", async () => {
    unitsSpentMock.mockResolvedValue(METRICS_UNITS_PER_PACIFIC_DAY - 1);
    selectMock.mockResolvedValue([...results("A", 70), ...results("B", 50)]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(idsPerCall()).toEqual([50]);
    expect(page.unitsUsed).toBe(1);
    expect(recordUnitsMock).toHaveBeenCalledWith(1, "numbers", NOW);
  });

  it("the next Pacific day's count starts again, so the job reads again", async () => {
    const nextDay = new Date("2026-11-03T13:00:00.000Z");
    unitsSpentMock.mockImplementation(async (now: Date) => (now.getTime() < nextDay.getTime() ? METRICS_UNITS_PER_PACIFIC_DAY : 0));
    selectMock.mockResolvedValue([...results("A", 70), ...results("B", 50)]);

    expect((await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW })).unitsUsed).toBe(0);
    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: nextDay });

    expect(page.unitsUsed).toBe(3);
    expect(recordUnitsMock).toHaveBeenCalledWith(3, "numbers", nextDay);
  });
});

describe("syncYouTubeMetricsPage — time budget", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops between calls once the page's time budget is used up, stamping only what it reached (the next page resumes)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    selectMock.mockResolvedValue(results("A", 200));
    // Each call takes 100 s: the third call would start 200 s into a 150 s budget.
    fetchBatchMock.mockImplementation(async (ids: string[]) => {
      vi.setSystemTime(Date.now() + 100_000);
      return { ok: true, byId: new Map(ids.map((id) => [id, found(id)])) };
    });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(METRICS_PAGE_BUDGET_MS).toBe(150_000);
    expect(fetchBatchMock).toHaveBeenCalledTimes(2);
    expect(page).toEqual({ attempted: 100, updated: 100, notFound: 0, errors: 0, unitsUsed: 2, stop: false, older: 0 });
    expect(stampedIds()).toHaveLength(100);
  });
});

describe("syncYouTubeMetricsPage — quota", () => {
  it("quotaExceeded stops the run: stop true, later chunks are not called and the refused chunk is not stamped", async () => {
    selectMock.mockResolvedValue([...results("A", 70), ...results("B", 50)]);
    fetchBatchMock
      .mockImplementationOnce(async (ids: string[]) => ({
        ok: true,
        byId: new Map(ids.map((id) => [id, found(id)])),
      }))
      .mockResolvedValueOnce({ ok: false, code: "YOUTUBE_METRICS_QUOTA_EXCEEDED", quotaExceeded: true });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).toHaveBeenCalledTimes(2);
    // The refused call is a unit spent (conservative); it was not a check.
    expect(page).toEqual({ attempted: 50, updated: 50, notFound: 0, errors: 0, unitsUsed: 2, stop: true, older: 0 });
    expect(stampedIds()).toHaveLength(50);
  });

  it("quotaExceeded on the first call stamps nothing (those videos are still the stalest)", async () => {
    selectMock.mockResolvedValue(results("A", 5));
    fetchBatchMock.mockResolvedValue({ ok: false, code: "YOUTUBE_METRICS_QUOTA_EXCEEDED", quotaExceeded: true });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(page).toEqual({ attempted: 0, updated: 0, notFound: 0, errors: 0, unitsUsed: 1, stop: true, older: 0 });
    expect(executeRawMock).not.toHaveBeenCalled();
  });
});

describe("syncYouTubeMetricsPage — failures are isolated", () => {
  it("a failed call counts its ids as errors and stamps them, then the next workspace is still fetched", async () => {
    selectMock.mockResolvedValue([...results("A", 3), ...results("B", 2)]);
    fetchBatchMock
      .mockResolvedValueOnce({ ok: false, code: "YOUTUBE_METRICS_HTTP_ERROR", quotaExceeded: false })
      .mockImplementationOnce(async (ids: string[]) => ({
        ok: true,
        byId: new Map(ids.map((id) => [id, found(id)])),
      }));

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(page).toEqual({ attempted: 5, updated: 2, notFound: 0, errors: 3, unitsUsed: 2, stop: false, older: 0 });
    expect(stampedIds().sort()).toEqual(["r-A-0", "r-A-1", "r-A-2", "r-B-0", "r-B-1"]);
  });

  it("an upsert that throws counts one error, is stamped, and does not stop the rest", async () => {
    selectMock.mockResolvedValue(results("A", 3));
    upsertMock.mockRejectedValueOnce(new Error("integer out of range")).mockResolvedValue({});

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(upsertMock).toHaveBeenCalledTimes(3);
    expect(page).toMatchObject({ attempted: 3, updated: 2, errors: 1, stop: false });
    expect(stampedIds()).toHaveLength(3);
  });

  it("a workspace with no connection, or one flagged needsReconnect, costs no call; its results are stamped and counted as errors", async () => {
    selectMock.mockResolvedValue([...results("GONE", 2), ...results("FLAGGED", 1), ...results("B", 1)]);
    findUniqueMock.mockImplementation(async ({ where }: { where: { workspaceId_platform: { workspaceId: string } } }) => {
      const ws = where.workspaceId_platform.workspaceId;
      if (ws === "GONE") return null;
      return {
        id: `conn-${ws}`,
        userId: `connector-${ws}`,
        accessToken: `token-${ws}`,
        expiresAt: FUTURE,
        needsReconnect: ws === "FLAGGED",
      };
    });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).toHaveBeenCalledTimes(1);
    expect(fetchBatchMock.mock.calls[0][1]).toBe("token-B");
    expect(page).toEqual({ attempted: 4, updated: 1, notFound: 0, errors: 3, unitsUsed: 1, stop: false, older: 0 });
    // Stamped, or they would sort first on every run and starve everyone else.
    expect(stampedIds().sort()).toEqual(["r-B-0", "r-FLAGGED-0", "r-GONE-0", "r-GONE-1"]);
  });

  it("resolves each workspace's connection once per page", async () => {
    selectMock.mockResolvedValue(results("A", 120));

    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(findUniqueMock).toHaveBeenCalledTimes(1);
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { workspaceId_platform: { workspaceId: "A", platform: "youtube" } },
    });
  });
});

describe("syncYouTubeMetricsPage — connection resolve refreshes under the lock", () => {
  const expired = {
    // The connection that published results("A", ...).
    id: "conn-A",
    userId: "connector-1",
    platform: "youtube",
    accessToken: "expired-token",
    refreshToken: "refresh-token",
    expiresAt: new Date("2020-01-01T00:00:00Z"),
    needsReconnect: false,
  };

  beforeEach(() => {
    selectMock.mockResolvedValue(results("A", 1));
  });

  it("an expired YouTube token goes through refreshConnectionToken, and the refreshed token is used", async () => {
    findUniqueMock.mockResolvedValue(expired);
    refreshConnectionTokenMock.mockResolvedValue({ ...expired, accessToken: "fresh-token" });

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(1);
    expect(refreshConnectionTokenMock.mock.calls[0][0]).toBe(expired);
    // The callback is the shared Google refresh, run on the row the lock re-read.
    const reread = { ...expired };
    refreshGoogleTokenMock.mockResolvedValue(reread);
    await refreshConnectionTokenMock.mock.calls[0][1](reread);
    expect(refreshGoogleTokenMock).toHaveBeenCalledWith(reread);
    expect(fetchBatchMock).toHaveBeenCalledWith(["A-v0"], "fresh-token");
    expect(page.updated).toBe(1);
  });

  it("a fresh token is used as is, without taking the lock", async () => {
    findUniqueMock.mockResolvedValue({ ...expired, accessToken: "good-token", expiresAt: FUTURE });

    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(refreshConnectionTokenMock).not.toHaveBeenCalled();
    expect(fetchBatchMock).toHaveBeenCalledWith(["A-v0"], "good-token");
  });

  it("a refresh that fails (flagged, gone, busy) skips the workspace instead of failing the page", async () => {
    findUniqueMock.mockResolvedValue(expired);
    refreshConnectionTokenMock.mockRejectedValue(
      Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY", status: 503 }),
    );

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(page).toMatchObject({ attempted: 1, updated: 0, errors: 1, unitsUsed: 0 });
  });

  // R23 client-journey L1 (lead review): a token in its last 5 minutes is
  // refreshed first (real clock); a failed early refresh uses the stored token.
  it("a token with 4 minutes left is refreshed; one with 10 minutes is used as is", async () => {
    findUniqueMock.mockResolvedValue({ ...expired, accessToken: "soon-token", expiresAt: new Date(Date.now() + 4 * 60_000) });
    refreshConnectionTokenMock.mockResolvedValue({ ...expired, accessToken: "fresh-token" });
    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });
    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(1);
    expect(fetchBatchMock).toHaveBeenCalledWith(["A-v0"], "fresh-token");

    refreshConnectionTokenMock.mockClear();
    fetchBatchMock.mockClear();
    findUniqueMock.mockResolvedValue({ ...expired, accessToken: "later-token", expiresAt: new Date(Date.now() + 10 * 60_000) });
    await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });
    expect(refreshConnectionTokenMock).not.toHaveBeenCalled();
    expect(fetchBatchMock).toHaveBeenCalledWith(["A-v0"], "later-token");
  });

  it("a failed refresh with 4 minutes left uses the stored token", async () => {
    findUniqueMock.mockResolvedValue({ ...expired, accessToken: "soon-token", expiresAt: new Date(Date.now() + 4 * 60_000) });
    refreshConnectionTokenMock.mockRejectedValue(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY", status: 503 }));

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).toHaveBeenCalledWith(["A-v0"], "soon-token");
    expect(page.errors).toBe(0);
  });

  it("a connection lookup that throws skips the workspace instead of failing the page", async () => {
    findUniqueMock.mockRejectedValue(new Error("db down"));

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(page).toMatchObject({ attempted: 1, errors: 1, unitsUsed: 0 });
  });
});

// R59 platform-clients L2: after Switch account, only results published through
// the workspace's current YouTube connection are read, as socialMetricsSync does.
describe("syncYouTubeMetricsPage — only the current connection's results", () => {
  it("does not read the old channel's result after a switch, and stamps it", async () => {
    const [old] = results("A", 1);
    selectMock.mockResolvedValue([{ ...old, socialConnectionId: "conn-old-channel" }]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
    expect(page).toEqual({ attempted: 1, updated: 0, notFound: 0, errors: 1, unitsUsed: 0, stop: false, older: 0 });
    expect(stampedIds()).toEqual([old.resultId]);
  });

  it("reads the current channel's result next to an old one", async () => {
    const [current, old] = results("A", 2);
    selectMock.mockResolvedValue([current, { ...old, socialConnectionId: "conn-old-channel" }]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock.mock.calls.map((call) => call[0])).toEqual([[current.externalPostId]]);
    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(page).toEqual({ attempted: 2, updated: 1, notFound: 0, errors: 1, unitsUsed: 1, stop: false, older: 0 });
    expect([...stampedIds()].sort()).toEqual([current.resultId, old.resultId].sort());
  });

  it("skips a result with no connection", async () => {
    const [orphan] = results("A", 1);
    selectMock.mockResolvedValue([{ ...orphan, socialConnectionId: null }]);

    const page = await syncYouTubeMetricsPage({ unitsLeft: 300, now: NOW });

    expect(fetchBatchMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
    expect(page).toMatchObject({ attempted: 1, updated: 0, errors: 1 });
  });
});

// R85: the daily run reads each connected channel's title again (channels.list
// mine=true, 1 quota unit), stalest first, so the stored title is never more
// than a day old; a connection flagged for over 30 days loses its title.
describe("refreshYouTubeChannelTitles", () => {
  const NOW_R = new Date("2026-12-04T08:00:00.000Z");
  const DAY = 24 * 60 * 60 * 1000;
  const UPDATED_AT = new Date("2026-12-01T00:00:00.000Z");
  type Row = {
    id: string;
    workspaceId: string;
    needsReconnect: boolean;
    refreshFailedAt: Date | null;
    accountIdentifier: string;
    metadata: Record<string, unknown>;
    updatedAt: Date;
    createdAt: Date;
  };
  let rows: Row[] = [];
  /** One connection per workspace: stored title, and when it was last read (missing = never). */
  function connection(ws: string, title: string, over: Partial<Row> & { readAt?: string } = {}): Row {
    const { readAt, ...rest } = over;
    return {
      id: `conn-${ws}`,
      workspaceId: ws,
      needsReconnect: false,
      refreshFailedAt: null,
      accountIdentifier: title,
      metadata: { channelId: `UC-${ws}`, channelTitle: title, ...(readAt ? { channelTitleReadAt: readAt } : {}) },
      updatedAt: UPDATED_AT,
      createdAt: new Date("2026-11-30T00:00:00.000Z"),
      ...rest,
    };
  }
  function serve(list: Row[]) {
    rows = list;
    connectionFindManyMock.mockImplementation(async () => rows.map((r) => ({ ...r })));
    findUniqueMock.mockImplementation(async ({ where }: { where: { workspaceId_platform?: { workspaceId: string }; id?: string } }) => {
      const row = rows.find((r) => r.workspaceId === where.workspaceId_platform?.workspaceId || r.id === where.id);
      return row
        ? {
            ...row,
            userId: `connector-${row.workspaceId}`,
            platform: "youtube",
            accessToken: `token-${row.workspaceId}`,
            refreshToken: "r",
            expiresAt: tokenExpired ? new Date(NOW_R.getTime() - 60_000) : FUTURE,
          }
        : null;
    });
  }
  let tokenExpired = false;
  const channel = (ws: string, title: string) =>
    new Response(JSON.stringify({ items: [{ id: `UC-${ws}`, snippet: { title } }] }), { status: 200 });
  /** Answers each call with its own channel, read from the Bearer token. */
  const answerOwnChannel = (title = "Fresh") =>
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const ws = String((init.headers as Record<string, string>).Authorization).replace("Bearer token-", "");
      return channel(ws, title);
    });
  const fetchMock = vi.fn();
  const refresh = (unitsLeft: number, now = NOW_R) => refreshYouTubeChannelTitles({ unitsLeft, now });
  const calledFor = () =>
    fetchMock.mock.calls.map(([, init]) => String((init as RequestInit & { headers: Record<string, string> }).headers.Authorization).replace("Bearer token-", ""));

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    connectionUpdateManyMock.mockResolvedValue({ count: 1 });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("R115-Y: the titles spend from the numbers job's share of the Pacific day, and record what they spent", async () => {
    serve([connection("a", "A"), connection("b", "B"), connection("c", "C")]);
    answerOwnChannel();
    unitsSpentMock.mockResolvedValue(METRICS_UNITS_PER_PACIFIC_DAY - 2);

    const result = await refresh(10);

    expect(unitsSpentMock).toHaveBeenCalledWith(NOW_R);
    expect(result.unitsUsed).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(recordUnitsMock).toHaveBeenCalledWith(2, "numbers", NOW_R);
  });

  it("writes a changed title and when it was read, with one channels.list call of 1 unit", async () => {
    serve([connection("a", "Old name")]);
    fetchMock.mockResolvedValue(channel("a", "New name"));

    const result = await refresh(10);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer token-a" });
    expect(connectionUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "conn-a", platform: "youtube", updatedAt: UPDATED_AT },
      data: {
        accountIdentifier: "New name",
        metadata: { channelId: "UC-a", channelTitle: "New name", channelTitleReadAt: NOW_R.toISOString() },
      },
    });
    expect(result).toEqual({ connections: 1, updated: 1, failed: 0, cleared: 0, unitsUsed: 1, stop: false });
  });

  it("the same title still records when it was read", async () => {
    serve([connection("a", "Same")]);
    fetchMock.mockResolvedValue(channel("a", "Same"));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "conn-a", platform: "youtube", updatedAt: UPDATED_AT },
      data: {
        accountIdentifier: "Same",
        metadata: { channelId: "UC-a", channelTitle: "Same", channelTitleReadAt: NOW_R.toISOString() },
      },
    });
    expect(result).toMatchObject({ updated: 1, failed: 0, unitsUsed: 1 });
  });

  it("a failed call leaves the old title, flags nothing and is not an error for the run", async () => {
    serve([connection("a", "Old name"), connection("b", "Other")]);
    fetchMock
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockRejectedValueOnce(new Error("socket hang up"));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).not.toHaveBeenCalled();
    expect(connectionUpdateMock).not.toHaveBeenCalled();
    expect(result).toEqual({ connections: 2, updated: 0, failed: 2, cleared: 0, unitsUsed: 2, stop: false });
  });

  it("an answer for another channel leaves the title, and says which connection in the log", async () => {
    const warn = vi.spyOn(logger, "warn");
    serve([connection("a", "Old name")]);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [{ id: "UC-other", snippet: { title: "X" } }] })));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ updated: 0, failed: 1 });
    // Tokens are shared per Google account (googleAccount.ts): a token that
    // answers for another channel must be traceable to its connection.
    expect(warn).toHaveBeenCalledWith("[Inngest] YouTube channel title: the sign-in answered for another channel", {
      connectionId: "conn-a",
      workspaceId: "a",
    });
    warn.mockRestore();
  });

  it("stops at the units left, and at YouTube's quota refusal", async () => {
    serve([connection("a", "A"), connection("b", "B"), connection("c", "C")]);
    answerOwnChannel();
    expect(await refresh(2)).toMatchObject({ unitsUsed: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { errors: [{ reason: "quotaExceeded" }] } }), { status: 403 }),
    );
    const refused = await refresh(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refused).toMatchObject({ unitsUsed: 1, stop: true });
  });

  it("with no units left, calls YouTube for nothing", async () => {
    serve([connection("a", "A")]);
    expect(await refresh(0)).toEqual({ connections: 0, updated: 0, failed: 0, cleared: 0, unitsUsed: 0, stop: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the stalest titles first, never-read ones before all, so two days with few units cover different channels", async () => {
    serve([
      connection("a", "A", { readAt: "2026-12-03T08:00:00.000Z" }),
      connection("b", "B", { readAt: "2026-11-20T08:00:00.000Z" }),
      connection("c", "C"),
      connection("d", "D", { readAt: "2026-12-01T08:00:00.000Z" }),
    ]);
    // Each write is applied to the rows, as the database would.
    connectionUpdateManyMock.mockImplementation(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      rows = rows.map((r) => (r.id === where.id ? { ...r, ...data } : r));
      return { count: 1 };
    });
    answerOwnChannel();

    await refresh(2, NOW_R);
    const dayOne = calledFor();
    fetchMock.mockClear();
    await refresh(2, new Date(NOW_R.getTime() + DAY));
    const dayTwo = calledFor();

    expect(dayOne).toEqual(["c", "b"]);
    expect(dayTwo).toEqual(["d", "a"]);
  });

  it("a connection flagged for more than 30 days gets a neutral label, with no call to YouTube", async () => {
    serve([connection("a", "Kim's Surf Channel", { needsReconnect: true, refreshFailedAt: new Date(NOW_R.getTime() - 31 * DAY) })]);

    const result = await refresh(10);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(connectionUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "conn-a", platform: "youtube", updatedAt: UPDATED_AT },
      data: { accountIdentifier: "YouTube channel", metadata: { channelId: "UC-a", channelTitle: "YouTube channel" } },
    });
    expect(result).toMatchObject({ cleared: 1, unitsUsed: 0 });
  });

  it("a connection flagged 29 days ago keeps its title, and one already neutral is not written again", async () => {
    serve([
      connection("a", "Kim's Surf Channel", { needsReconnect: true, refreshFailedAt: new Date(NOW_R.getTime() - 29 * DAY) }),
      connection("b", "YouTube channel", { needsReconnect: true, refreshFailedAt: new Date(NOW_R.getTime() - 90 * DAY) }),
    ]);

    const result = await refresh(10);

    expect(connectionUpdateManyMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ cleared: 0, connections: 0 });
  });

  // R85 fix round 2: a title not read for over 30 days goes, flagged or not.
  const daysAgo = (n: number) => new Date(NOW_R.getTime() - n * DAY).toISOString();

  it("an unflagged row last read 31 days ago whose read fails today gets the neutral label", async () => {
    serve([connection("a", "Kim's Surf Channel", { readAt: daysAgo(31) })]);
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(connectionUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "conn-a", platform: "youtube", updatedAt: UPDATED_AT },
      data: {
        accountIdentifier: "YouTube channel",
        metadata: { channelId: "UC-a", channelTitle: "YouTube channel", channelTitleReadAt: daysAgo(31) },
      },
    });
    expect(result).toMatchObject({ failed: 1, cleared: 1 });
  });

  it("an unflagged row read 31 days ago with no units left is cleared too", async () => {
    serve([connection("a", "Kim", { readAt: daysAgo(31) })]);

    expect(await refresh(0)).toMatchObject({ cleared: 1, unitsUsed: 0 });
  });

  it("an unflagged row read 29 days ago keeps its title when today's read fails", async () => {
    serve([connection("a", "Kim", { readAt: daysAgo(29) })]);
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ cleared: 0 });
  });

  it("a row connected today with no read time keeps its title; one connected 31 days ago with none is cleared", async () => {
    serve([
      connection("a", "New", { createdAt: new Date(NOW_R.getTime() - 60_000) }),
      connection("b", "Old", { createdAt: new Date(NOW_R.getTime() - 31 * DAY) }),
    ]);

    const result = await refresh(0);

    expect(connectionUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(connectionUpdateManyMock.mock.calls[0][0].where.id).toBe("conn-b");
    expect(result).toMatchObject({ cleared: 1 });
  });

  it("a stale row read successfully today keeps the real title, and a cleared one gets it back on a later read", async () => {
    serve([connection("a", "YouTube channel", { readAt: daysAgo(40) })]);
    fetchMock.mockResolvedValue(channel("a", "Kim's Surf Channel"));

    const result = await refresh(10);

    expect(connectionUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(connectionUpdateManyMock.mock.calls[0][0].data).toEqual({
      accountIdentifier: "Kim's Surf Channel",
      metadata: { channelId: "UC-a", channelTitle: "Kim's Surf Channel", channelTitleReadAt: NOW_R.toISOString() },
    });
    expect(result).toMatchObject({ updated: 1, cleared: 0 });
  });

  // R86: every write is made against the row as it is just before the write. The
  // fake database below honours the updatedAt guard and bumps updatedAt on every
  // write, and the token refresh writes the row, as the real ones do.
  describe("R86: writes after a token refresh, a Reconnect or a Disconnect during the step", () => {
    const bump = (row: Row) => ({ ...row, updatedAt: new Date(row.updatedAt.getTime() + 1000) });
    beforeEach(() => {
      tokenExpired = true;
      connectionUpdateManyMock.mockImplementation(
        async ({ where, data }: { where: { id: string; updatedAt?: Date; needsReconnect?: boolean }; data: Partial<Row> }) => {
          const row = rows.find((r) => r.id === where.id);
          if (!row) return { count: 0 };
          if (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 };
          if (where.needsReconnect !== undefined && row.needsReconnect !== where.needsReconnect) return { count: 0 };
          rows = rows.map((r) => (r.id === where.id ? bump({ ...r, ...data }) : r));
          return { count: 1 };
        },
      );
      // The refresh writes the new token to the row (googleTokens.ts), which moves updatedAt.
      refreshGoogleTokenMock.mockImplementation(async (current: { id: string; workspaceId: string }) => {
        rows = rows.map((r) => (r.id === current.id ? bump(r) : r));
        return { ...current, accessToken: `token-${current.workspaceId}`, expiresAt: FUTURE };
      });
    });
    afterEach(() => {
      tokenExpired = false;
    });
    const titleOf = (id: string) => rows.find((r) => r.id === id);

    it("the token is refreshed and the read fails: a title unread 31 days is cleared", async () => {
      serve([connection("a", "Kim's Surf Channel", { readAt: daysAgo(31) })]);
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [] }), { status: 200 }));

      const result = await refresh(10);

      expect(refreshGoogleTokenMock).toHaveBeenCalledTimes(1);
      expect(titleOf("conn-a")).toMatchObject({
        accountIdentifier: "YouTube channel",
        metadata: { channelId: "UC-a", channelTitle: "YouTube channel" },
      });
      expect(result).toMatchObject({ failed: 1, cleared: 1 });
    });

    it("the token is refreshed and YouTube refuses the read (403): a title unread 31 days is cleared", async () => {
      serve([connection("a", "Kim's Surf Channel", { readAt: daysAgo(31) })]);
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { errors: [{ reason: "forbidden" }] } }), { status: 403 }));

      const result = await refresh(10);

      expect(titleOf("conn-a")?.accountIdentifier).toBe("YouTube channel");
      expect(result).toMatchObject({ cleared: 1 });
    });

    it("the token is refreshed and the read succeeds: the new title is written", async () => {
      serve([connection("a", "Old name", { readAt: daysAgo(31) })]);
      fetchMock.mockResolvedValue(channel("a", "New name"));

      const result = await refresh(10);

      expect(titleOf("conn-a")).toMatchObject({
        accountIdentifier: "New name",
        metadata: { channelId: "UC-a", channelTitle: "New name", channelTitleReadAt: NOW_R.toISOString() },
      });
      expect(result).toMatchObject({ updated: 1, cleared: 0 });
    });

    const reconnectDuringRead = (answer: Response) =>
      fetchMock.mockImplementation(async () => {
        const readAtReconnect = new Date(NOW_R.getTime() + 1000).toISOString();
        rows = rows.map((r) =>
          r.id === "conn-a"
            ? bump({
                ...r,
                accountIdentifier: "Reconnected",
                metadata: { channelId: "UC-a", channelTitle: "Reconnected", channelTitleReadAt: readAtReconnect },
              })
            : r,
        );
        return answer;
      });

    it("a Reconnect landing between the read and the write keeps its title when the read succeeds", async () => {
      serve([connection("a", "Old name", { readAt: daysAgo(31) })]);
      reconnectDuringRead(channel("a", "Older answer"));

      await refresh(10);

      expect(titleOf("conn-a")).toMatchObject({ accountIdentifier: "Reconnected", metadata: { channelTitle: "Reconnected" } });
    });

    it("a Reconnect landing between the read and the write keeps its title when the read fails", async () => {
      serve([connection("a", "Old name", { readAt: daysAgo(31) })]);
      reconnectDuringRead(new Response("{}", { status: 500 }));

      const result = await refresh(10);

      expect(titleOf("conn-a")).toMatchObject({ accountIdentifier: "Reconnected", metadata: { channelTitle: "Reconnected" } });
      expect(result).toMatchObject({ cleared: 0 });
    });

    it("a Disconnect landing during the read recreates nothing", async () => {
      serve([connection("a", "Old name", { readAt: daysAgo(31) })]);
      fetchMock.mockImplementation(async () => {
        rows = [];
        return channel("a", "New name");
      });

      const result = await refresh(10);

      expect(rows).toEqual([]);
      expect(result).toMatchObject({ updated: 0, cleared: 0 });
    });

    it("a read that succeeded but whose write lost the guard 3 times is not cleared, though its read time is 31 days old", async () => {
      serve([connection("a", "Kim's Surf Channel", { readAt: daysAgo(31) })]);
      fetchMock.mockResolvedValue(channel("a", "Kim's Surf Channel"));
      const realWrite = connectionUpdateManyMock.getMockImplementation()!;
      let lost = 0;
      connectionUpdateManyMock.mockImplementation(async (args: Parameters<typeof realWrite>[0]) => {
        // Every title write loses to a token write; any other write goes through.
        if (args.data.accountIdentifier !== "YouTube channel") {
          lost += 1;
          rows = rows.map((r) => (r.id === args.where.id ? bump(r) : r));
          return { count: 0 };
        }
        return realWrite(args);
      });

      const result = await refresh(10);

      expect(lost).toBe(3);
      expect(titleOf("conn-a")?.accountIdentifier).toBe("Kim's Surf Channel");
      expect(result).toMatchObject({ updated: 0, cleared: 0 });
    });

    it("the token is refreshed and the read fails: a title unread 29 days is kept", async () => {
      serve([connection("a", "Kim", { readAt: daysAgo(29) })]);
      fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));

      const result = await refresh(10);

      expect(titleOf("conn-a")?.accountIdentifier).toBe("Kim");
      expect(result).toMatchObject({ cleared: 0 });
    });

    it("a token written between the clearing's read and its write is kept, and the clearing still happens", async () => {
      serve([connection("a", "Kim", { readAt: daysAgo(31) })]);
      tokenExpired = false;
      let writes = 0;
      const realWrite = connectionUpdateManyMock.getMockImplementation()!;
      connectionUpdateManyMock.mockImplementation(async (args: Parameters<typeof realWrite>[0]) => {
        // The first attempt loses a race with a token write; the next one sees the new row.
        if (writes++ === 0) rows = rows.map((r) => (r.id === "conn-a" ? bump({ ...r, accessTokenWritten: true } as Row) : r));
        return realWrite(args);
      });

      const result = await refresh(0);

      expect(titleOf("conn-a")).toMatchObject({ accountIdentifier: "YouTube channel", accessTokenWritten: true });
      expect(result).toMatchObject({ cleared: 1 });
    });
  });

  it("clears an old flagged title even when no units are left", async () => {
    serve([connection("a", "Kim", { needsReconnect: true, refreshFailedAt: new Date(NOW_R.getTime() - 40 * DAY) })]);

    expect(await refresh(0)).toMatchObject({ cleared: 1, unitsUsed: 0 });
  });
});
