import { beforeEach, describe, expect, it, vi } from "vitest";

const { findManyMock } = vi.hoisted(() => ({ findManyMock: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJobResult: { findMany: findManyMock },
  },
}));

import {
  METRICS_DAILY_FULL_HOUR_UTC,
  METRICS_MAX_PAGES_PER_RUN,
  METRICS_MIN_REFRESH_MS,
  METRICS_PAGE_SIZE,
  METRICS_UNITS_PER_PACIFIC_DAY,
  METRICS_UNITS_PER_RUN,
  YOUTUBE_STATS_IDS_PER_CALL,
  isDailyFullMetricsRun,
  selectYouTubeMetricEligibleResults,
} from "@/server/jobs/metricsScanner";
import * as metricsScanner from "@/server/jobs/metricsScanner";
import { SOCIAL_METRICS_MAX_AGE_MS } from "@/server/jobs/socialMetricsSync";

beforeEach(() => {
  findManyMock.mockReset();
});

describe("metrics sync constants (2026-11-01 scale audit, jobs)", () => {
  it("pages 200 results, at most 10 pages and 187 quota units a run, re-checking a video after 50 minutes", () => {
    expect(METRICS_PAGE_SIZE).toBe(200);
    expect(METRICS_MAX_PAGES_PER_RUN).toBe(10);
    // R115-Y: the day's share spread over the 24 hourly runs, rounded down, so
    // the share lasts the whole Pacific day: 187 x 24 = 4,488 of 4,500.
    expect(METRICS_UNITS_PER_RUN).toBe(Math.floor(METRICS_UNITS_PER_PACIFIC_DAY / 24));
    expect(METRICS_UNITS_PER_RUN).toBe(187);
    expect(METRICS_UNITS_PER_RUN * 24).toBeLessThanOrEqual(METRICS_UNITS_PER_PACIFIC_DAY);
    expect(METRICS_MIN_REFRESH_MS).toBe(3_000_000);
    expect(YOUTUBE_STATS_IDS_PER_CALL).toBe(50);
  });

  it("re-check interval sits below the hourly cron, so start-time jitter cannot skip a cycle (R27)", () => {
    // Run N+1 selects with `now' - METRICS_MIN_REFRESH_MS`. At exactly one hour a
    // result stamped late in run N is eligible only if run N+1 starts as late in
    // its hour as run N did; the slack makes that always true.
    const CRON_INTERVAL_MS = 60 * 60 * 1000;
    expect(METRICS_MIN_REFRESH_MS).toBeLessThan(CRON_INTERVAL_MS);
    // A result stamped 4 minutes after its tick (a slow page) is still eligible
    // when the next run starts 4 minutes EARLY relative to its tick (jitter).
    const MINUTE = 60 * 1000;
    const stampedAt = 4 * MINUTE;
    const nextRunStart = CRON_INTERVAL_MS - 4 * MINUTE;
    expect(stampedAt).toBeLessThan(nextRunStart - METRICS_MIN_REFRESH_MS);
  });

  it("no longer exports the fixed newest-100 batch", () => {
    expect(metricsScanner).not.toHaveProperty("METRICS_SYNC_BATCH");
  });
});

describe("selectYouTubeMetricEligibleResults", () => {
  const NOW = new Date("2026-11-02T13:00:00.000Z");

  it("queries successful YouTube results with a video id that were never checked or not within the last 50 minutes, least-recently-checked first", async () => {
    findManyMock.mockResolvedValue([]);

    await selectYouTubeMetricEligibleResults(undefined, NOW);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    const arg = findManyMock.mock.calls[0][0];
    expect(arg.where).toEqual({
      platform: "youtube",
      status: "success",
      externalPostId: { not: null },
      socialConnectionId: { not: null },
      // R77-Y: only videos finished within the social sync's 60 days.
      updatedAt: { gte: new Date("2026-09-03T13:00:00.000Z") },
      OR: [
        { metricsCheckedAt: null },
        { metricsCheckedAt: { lt: new Date("2026-11-02T12:10:00.000Z") } },
      ],
    });
    expect(arg.orderBy).toEqual([
      { metricsCheckedAt: { sort: "asc", nulls: "first" } },
      { createdAt: "desc" },
    ]);
    expect(arg.take).toBe(METRICS_PAGE_SIZE);
    // Pulls userId/workspaceId off the parent job (PostJobResult has neither
    // column itself). Team Workspaces (Task 5): workspaceId is now needed so
    // the sync can look up the workspace-scoped connection instead of the
    // personal-workspace bridge.
    expect(arg.select).toMatchObject({
      id: true,
      // R77-Y: when the result finished, to count the older videos a run read.
      updatedAt: true,
      externalPostId: true,
      socialConnectionId: true,
      postJob: { select: { userId: true, workspaceId: true } },
    });
  });

  it("measures the 50 minutes from `now` (METRICS_MIN_REFRESH_MS), defaulting to the current time", async () => {
    findManyMock.mockResolvedValue([]);
    const before = Date.now();

    await selectYouTubeMetricEligibleResults();

    const lt: Date = findManyMock.mock.calls[0][0].where.OR[1].metricsCheckedAt.lt;
    expect(lt.getTime()).toBeGreaterThanOrEqual(before - METRICS_MIN_REFRESH_MS);
    expect(lt.getTime()).toBeLessThanOrEqual(Date.now() - METRICS_MIN_REFRESH_MS);
  });

  // R77-Y: the same age cap as the social sync, so the hourly selection stops
  // growing with every video ever posted. An older video is never selected, so
  // nothing reads or writes its stored numbers (the 30-day purge removes them).
  describe("age cap (SOCIAL_METRICS_MAX_AGE_MS on updatedAt, when the result finished)", () => {
    const DAY = 86_400_000;
    const cutoff = async () => {
      findManyMock.mockResolvedValue([]);
      await selectYouTubeMetricEligibleResults(undefined, NOW);
      return (findManyMock.mock.calls[0][0].where.updatedAt as { gte: Date }).gte;
    };

    it("reuses the social sync's constant (60 days)", async () => {
      expect(SOCIAL_METRICS_MAX_AGE_MS).toBe(60 * DAY);
      expect((await cutoff()).getTime()).toBe(NOW.getTime() - SOCIAL_METRICS_MAX_AGE_MS);
    });

    it("a video finished one day past the cap is not selected", async () => {
      const finished = new Date(NOW.getTime() - SOCIAL_METRICS_MAX_AGE_MS - DAY);
      expect(finished.getTime() >= (await cutoff()).getTime()).toBe(false);
    });

    it("marks each selected video older than the cap or not, so a run can count the older ones it read", async () => {
      findManyMock.mockResolvedValue([
        {
          id: "old",
          updatedAt: new Date(NOW.getTime() - SOCIAL_METRICS_MAX_AGE_MS - DAY),
          externalPostId: "v-old",
          socialConnectionId: "c",
          postJob: { userId: "u", workspaceId: "w" },
        },
        {
          id: "new",
          updatedAt: new Date(NOW.getTime() - DAY),
          externalPostId: "v-new",
          socialConnectionId: "c",
          postJob: { userId: "u", workspaceId: "w" },
        },
      ]);

      const rows = await selectYouTubeMetricEligibleResults(undefined, NOW, { includeOlder: true });

      expect(rows.map((r) => [r.resultId, r.older])).toEqual([
        ["old", true],
        ["new", false],
      ]);
    });

    it("a video finished just inside the cap is selected", async () => {
      const finished = new Date(NOW.getTime() - SOCIAL_METRICS_MAX_AGE_MS + 60_000);
      expect(finished.getTime() >= (await cutoff()).getTime()).toBe(true);
    });
  });

  // R77-Y (coordinator ruling): the run at METRICS_DAILY_FULL_HOUR_UTC also
  // reads the videos past the cap, so their stored numbers are refreshed well
  // inside YouTube's 30 days and purgeStaleYouTubeMetrics never empties an old
  // report while the video still exists.
  describe("the daily run reads older videos too", () => {
    it("drops the age cap when includeOlder is set, keeping the rest of the query and its order", async () => {
      findManyMock.mockResolvedValue([]);

      await selectYouTubeMetricEligibleResults(undefined, NOW, { includeOlder: true });
      await selectYouTubeMetricEligibleResults(undefined, NOW);

      const [daily, hourly] = findManyMock.mock.calls.map((call) => call[0]);
      expect(daily.where).not.toHaveProperty("updatedAt");
      const { updatedAt, ...rest } = hourly.where;
      expect(updatedAt).toBeDefined();
      expect(daily.where).toEqual(rest);
      expect(daily.orderBy).toEqual(hourly.orderBy);
      expect(daily.take).toBe(METRICS_PAGE_SIZE);
    });
  });

  it("honors a custom take (bounded batch)", async () => {
    findManyMock.mockResolvedValue([]);
    await selectYouTubeMetricEligibleResults(5, NOW);
    expect(findManyMock.mock.calls[0][0].take).toBe(5);
  });

  it("flattens rows into the denormalized eligible shape (resultId/userId/workspaceId/platform/externalPostId)", async () => {
    findManyMock.mockResolvedValue([
      { id: "r1", externalPostId: "vidA", socialConnectionId: "conn-1", postJob: { userId: "user-1", workspaceId: "ws-1" } },
      { id: "r2", externalPostId: "vidB", socialConnectionId: "conn-2", postJob: { userId: "user-2", workspaceId: "ws-2" } },
    ]);

    const result = await selectYouTubeMetricEligibleResults(undefined, NOW);

    expect(result).toEqual([
      { resultId: "r1", userId: "user-1", workspaceId: "ws-1", platform: "youtube", externalPostId: "vidA", socialConnectionId: "conn-1", older: false },
      { resultId: "r2", userId: "user-2", workspaceId: "ws-2", platform: "youtube", externalPostId: "vidB", socialConnectionId: "conn-2", older: false },
    ]);
  });

  it("defensively skips any row whose externalPostId is null despite the WHERE", async () => {
    findManyMock.mockResolvedValue([
      { id: "r1", externalPostId: null, socialConnectionId: "conn-1", postJob: { userId: "user-1", workspaceId: "ws-1" } },
      { id: "r2", externalPostId: "vidB", socialConnectionId: "conn-1", postJob: { userId: "user-1", workspaceId: "ws-1" } },
    ]);

    const result = await selectYouTubeMetricEligibleResults(undefined, NOW);

    expect(result).toEqual([
      { resultId: "r2", userId: "user-1", workspaceId: "ws-1", platform: "youtube", externalPostId: "vidB", socialConnectionId: "conn-1", older: false },
    ]);
  });

  // R59 platform-clients L2: a result whose connection was removed (Switch
  // account sets it to null) is never read again.
  it("skips a result with no connection, even if the WHERE let one through", async () => {
    findManyMock.mockResolvedValue([
      { id: "r1", externalPostId: "vidA", socialConnectionId: null, postJob: { userId: "user-1", workspaceId: "ws-1" } },
    ]);

    expect(await selectYouTubeMetricEligibleResults(undefined, NOW)).toEqual([]);
  });
});

describe("isDailyFullMetricsRun (R77-Y): from the run's scheduled time, not the clock", () => {
  const at = (iso: string) => new Date(iso).getTime();
  const hh = String(METRICS_DAILY_FULL_HOUR_UTC).padStart(2, "0");
  const before = String(METRICS_DAILY_FULL_HOUR_UTC - 1).padStart(2, "0");
  const after = String(METRICS_DAILY_FULL_HOUR_UTC + 1).padStart(2, "0");

  it("is a fixed UTC hour with no other daily job on it", () => {
    // Other daily crons (inngest-functions.ts): 04:45, 09:30, 10:45, 12:00, 13:00, 15:00, 16:00.
    expect(METRICS_DAILY_FULL_HOUR_UTC).toBe(8);
  });

  it("is at or after YouTube's quota reset (midnight Pacific) in both PST and PDT", () => {
    const pacific = (iso: string) =>
      new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(
        new Date(iso),
      );
    // PST (UTC-8): the reset is 08:00 UTC, so the run starts at it.
    expect(Number(pacific(`2026-01-15T${hh}:00:00.000Z`))).toBe(0);
    // PDT (UTC-7): the reset is 07:00 UTC, so the run is an hour after it.
    expect(Number(pacific(`2026-07-15T${hh}:00:00.000Z`))).toBe(1);
  });

  it("the run scheduled for the hour is the daily run", () => {
    expect(isDailyFullMetricsRun(at(`2026-12-04T${hh}:00:00.000Z`))).toBe(true);
  });

  it("a late run (event time 59 minutes into the slot) still counts", () => {
    expect(isDailyFullMetricsRun(at(`2026-12-04T${hh}:59:00.000Z`))).toBe(true);
  });

  it("the runs of the hours around it are not", () => {
    expect(isDailyFullMetricsRun(at(`2026-12-04T${before}:59:59.999Z`))).toBe(false);
    expect(isDailyFullMetricsRun(at(`2026-12-04T${after}:00:00.000Z`))).toBe(false);
  });

  // R78-E: the handler never passes none; it passes the run's start instead.
  it("no usable time answers false", () => {
    expect(isDailyFullMetricsRun(undefined)).toBe(false);
    expect(isDailyFullMetricsRun(Number.NaN)).toBe(false);
  });
});

/**
 * R77-Y: a year of the sync against an in-memory table, with the real
 * selection query evaluated by a tiny interpreter of the clauses it uses. Each
 * run reads up to the per-run limit (METRICS_MAX_PAGES_PER_RUN pages of
 * METRICS_PAGE_SIZE) and stamps what it read, as syncYouTubeMetricsPage does.
 */
describe("a year of one video a day from 20 workspaces: every number refreshed inside 30 days", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  type Row = { id: string; updatedAt: Date; metricsCheckedAt: Date | null; ws: string };

  function fakeTable(rows: Row[]) {
    findManyMock.mockImplementation(
      async (args: {
        where: {
          updatedAt?: { gte: Date };
          OR: [unknown, { metricsCheckedAt: { lt: Date } }];
        };
        take: number;
      }) => {
        const gte = args.where.updatedAt?.gte;
        const lt = args.where.OR[1].metricsCheckedAt.lt;
        return rows
          .filter((r) => (!gte || r.updatedAt >= gte) && (r.metricsCheckedAt === null || r.metricsCheckedAt < lt))
          .sort(
            (a, b) =>
              (a.metricsCheckedAt?.getTime() ?? -Infinity) - (b.metricsCheckedAt?.getTime() ?? -Infinity) ||
              b.updatedAt.getTime() - a.updatedAt.getTime(),
          )
          .slice(0, args.take)
          .map((r) => ({
            id: r.id,
            updatedAt: r.updatedAt,
            externalPostId: `v-${r.id}`,
            socialConnectionId: `c-${r.ws}`,
            postJob: { userId: "u", workspaceId: r.ws },
          }));
      },
    );
  }

  /** One run: pages until a short page or the page limit; stamps each page at `now`. */
  async function runAt(rows: Row[], now: Date) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const includeOlder = isDailyFullMetricsRun(now.getTime());
    let read = 0;
    for (let i = 0; i < METRICS_MAX_PAGES_PER_RUN; i++) {
      const page = await selectYouTubeMetricEligibleResults(METRICS_PAGE_SIZE, now, { includeOlder });
      for (const item of page) byId.get(item.resultId)!.metricsCheckedAt = now;
      read += page.length;
      if (page.length < METRICS_PAGE_SIZE) break;
    }
    return read;
  }

  it("7,300 videos (20 x 365): the older ones cycle in 4 days, the oldest-refreshed first", async () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const rows: Row[] = [];
    // A year already posted, every video last read a year ago (worst start).
    for (let d = 0; d < 365; d++) {
      for (let w = 0; w < 20; w++) {
        rows.push({ id: `${d}-${w}`, updatedAt: new Date(start.getTime() + d * DAY), metricsCheckedAt: start, ws: `w${w}` });
      }
    }
    expect(rows).toHaveLength(7_300);
    const day0 = new Date(start.getTime() + 365 * DAY);
    fakeTable(rows);

    const lastRead = new Map<string, number>();
    let maxGapDays = 0;
    for (let h = 0; h < 10 * 24; h++) {
      const now = new Date(day0.getTime() + h * HOUR);
      const before = new Map(rows.map((r) => [r.id, r.metricsCheckedAt?.getTime()]));
      await runAt(rows, now);
      for (const r of rows) {
        if (r.metricsCheckedAt!.getTime() !== before.get(r.id)) {
          const prev = lastRead.get(r.id);
          if (prev !== undefined) maxGapDays = Math.max(maxGapDays, (now.getTime() - prev) / DAY);
          lastRead.set(r.id, now.getTime());
        }
      }
    }
    // Every video was read within the 10 days, and none waited more than 4
    // days between reads: 6,100 older videos / 2,000 a daily run = 4 days.
    expect(lastRead.size).toBe(7_300);
    expect(maxGapDays).toBeLessThanOrEqual(4);
  }, 60_000);

  it("an hourly run at another hour ignores a 90-day-old video; the daily-hour run reads it", async () => {
    const now = new Date("2026-12-04T07:00:00.000Z");
    const rows: Row[] = [
      { id: "old", updatedAt: new Date(now.getTime() - 90 * DAY), metricsCheckedAt: new Date(now.getTime() - DAY), ws: "w" },
    ];
    fakeTable(rows);

    expect(await runAt(rows, now)).toBe(0);
    const daily = new Date(`2026-12-04T${String(METRICS_DAILY_FULL_HOUR_UTC).padStart(2, "0")}:00:00.000Z`);
    expect(await runAt(rows, daily)).toBe(1);
  });

  it("a retried page right after a page stamped reads none of the same videos again", async () => {
    const now = new Date(`2026-12-04T${String(METRICS_DAILY_FULL_HOUR_UTC).padStart(2, "0")}:00:00.000Z`);
    const rows: Row[] = Array.from({ length: 150 }, (_, i) => ({
      id: `r${i}`,
      updatedAt: new Date(now.getTime() - 100 * DAY),
      metricsCheckedAt: new Date(now.getTime() - 3 * DAY),
      ws: "w",
    }));
    fakeTable(rows);

    expect(await runAt(rows, now)).toBe(150);
    expect(await runAt(rows, new Date(now.getTime() + 60_000))).toBe(0);
  });
});
