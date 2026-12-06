import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { SOCIAL_METRICS_MAX_AGE_MS } from "@/server/jobs/socialMetricsSync";

/**
 * Roadmap Phase 8 (analytics — post performance, §7.3) — selection logic for the
 * YouTube metrics sync cron, extracted from the Inngest function so the
 * "which results are eligible to fetch now" query is unit-testable with a mocked
 * prisma (mirrors `scheduledScanner.claimDueScheduledJobs`).
 */

/**
 * 2026-11-01 scale audit (jobs, YouTube metrics): the hourly sync refreshes the
 * results least recently CHECKED first, 50 ids per `videos.list` call, within a
 * per-run quota budget. It used to refresh the newest 100 results only, one call
 * each, so older videos stopped being refreshed.
 */

/** Results selected per page; a run reads up to {@link METRICS_MAX_PAGES_PER_RUN} pages. */
export const METRICS_PAGE_SIZE = 200;

/** Pages (`sync-page-<i>` steps) per run: at most 2,000 results an hour. */
export const METRICS_MAX_PAGES_PER_RUN = 10;

/**
 * R115-Y: the most units the numbers job (the hourly videos.list pages and the
 * daily channel titles) spends in one Pacific day, counted in the quota store
 * (youtubeQuota.ts); at it the job stops until midnight Pacific. YouTube gives
 * the app 10,000 units a day for every client together. A cover costs 50
 * (thumbnails.set), and at most 100 videos a day can carry one (the
 * videos.insert bucket, YOUTUBE_DAILY_UPLOAD_LIMIT): 5,000. 500 more stay for
 * connects (channels.list, 1 unit each) and calls Google counts that we do not.
 * That leaves 4,500: 187 calls an hour ({@link METRICS_UNITS_PER_RUN}), about
 * two an hour (100 videos) for each of 90 clients. Before, above ~32 clients
 * posting video daily every run spent its 300 (7,200 a day), and covers and
 * connects failed for want of units.
 */
export const METRICS_UNITS_PER_PACIFIC_DAY = 4_500;

/**
 * YouTube quota units one hourly run may spend (`videos.list` costs 1 unit a
 * call): the day's share over the 24 runs, rounded down (187; 4,488 a day), so
 * the share lasts until midnight Pacific and afternoon videos still get their
 * numbers. At 300 a run, ~90 clients used the share up after 15 runs.
 * https://developers.google.com/youtube/v3/determine_quota_cost
 */
export const METRICS_UNITS_PER_RUN = Math.floor(METRICS_UNITS_PER_PACIFIC_DAY / 24);

/**
 * A result checked within this long is not selected again. It MUST stay below the
 * cron interval (hourly): run N+1 selects with `now' - this`, and a result that
 * run N stamped late in its page is eligible only if `now'` is at least that far
 * past the stamp. At exactly one hour that is true only when run N+1 starts as
 * late in its hour as run N did, which start-time jitter makes close to a coin
 * flip; every miss skips the whole queue for that hour and degrades the cadence
 * from hourly to 1.5-2 h. 50 minutes leaves 10 minutes of slack under the tick.
 * (Controller ruling R27.)
 */
export const METRICS_MIN_REFRESH_MS = 3_000_000;

/**
 * Video ids per `videos.list` call. UNCONFIRMED: 50 comes from secondary
 * sources, not the official reference (plan U4). A wrong cap only leaves metrics
 * stale: the call fails and its ids are retried an hour later.
 * https://developers.google.com/youtube/v3/docs/videos/list
 */
export const YOUTUBE_STATS_IDS_PER_CALL = 50;

/**
 * R77-Y: the UTC hour whose run also reads the videos past the 60-day cap.
 * Once a day keeps every stored number refreshed well inside YouTube's 30 days
 * (purgeStaleYouTubeMetrics deletes older ones), so old reports keep their
 * numbers. 08:00 UTC is at or just after YouTube's quota reset all year
 * (midnight Pacific is 08:00 UTC in PST, 07:00 UTC in PDT), so this, the
 * biggest run, spends from a fresh day instead of what 23 hourly runs left;
 * no other daily job runs then.
 */
export const METRICS_DAILY_FULL_HOUR_UTC = 8;

/**
 * Whether the run scheduled at `eventTs` (the cron event's time, in ms) is the
 * daily one. From the event, not the clock in a step: a late, replayed or
 * retried run makes the same choice. No usable time answers false, but the
 * handler never passes none: without an event time it passes the run's start,
 * taken once in a step (youtubePostMetricsSync in inngest-functions.ts).
 */
export function isDailyFullMetricsRun(eventTs: number | undefined): boolean {
  if (eventTs === undefined || !Number.isFinite(eventTs)) return false;
  return new Date(eventTs).getUTCHours() === METRICS_DAILY_FULL_HOUR_UTC;
}

/** A successful, fetchable YouTube post result. Carries the denormalized identity
 * the metric row stores (userId/platform/externalPostId), so a later connection
 * or result deletion never strands the metric. */
export interface EligibleMetricResult {
  /** The originating PostJobResult id — stored as the metric's OPTIONAL SetNull link. */
  resultId: string;
  /** The post's creator; denormalized onto the metric for legacy compat (Team
   *  Workspaces: the metric row's `userId` is stamped from the connection's
   *  connector instead — see inngest-functions.ts — but this field stays for
   *  attribution/logging). */
  userId: string;
  /** Team Workspaces (Task 5) — the post's tenant. Scopes the connection
   *  lookup (a shared workspace connection, not a personal-workspace bridge)
   *  and is stamped onto the metric row. */
  workspaceId: string;
  platform: Platform;
  /** The YouTube video id (PostJobResult.externalPostId). */
  externalPostId: string;
  /** The connection that published it. R59 platform-clients L2: the sync reads
   *  only the workspace's current YouTube connection's results. */
  socialConnectionId: string;
  /** R77-Y: finished before the 60-day cap (only the daily run selects it). */
  older?: boolean;
}

/**
 * Select one page of results eligible for a metric fetch right now: successful
 * `youtube` results with a non-null `externalPostId` (the video id) that were
 * never checked or were last checked more than {@link METRICS_MIN_REFRESH_MS}
 * before `now`, and finished within SOCIAL_METRICS_MAX_AGE_MS (60 days) unless
 * `opts.includeOlder` (the daily run, {@link isDailyFullMetricsRun}).
 *
 * 2026-11-01 scale audit (jobs, YouTube metrics): ordered LEAST-RECENTLY-CHECKED
 * first (`metricsCheckedAt` ascending, never-checked first), then newest post
 * first. `metricsCheckedAt` is stamped on every attempt - found, not found or
 * error - so a deleted or private video (which never gets a metric row) moves to
 * the back of the line after one try instead of sorting first forever, as it
 * would have by `PostMetric.fetchedAt`. This replaces the v1 "newest 100 posts"
 * order, which never reached older videos (review Minor #3). The batch is still
 * GLOBAL across users and workspaces (no scope), so the run's unit budget, not
 * the selector, bounds the cost. Served by
 * `@@index([platform, status, metricsCheckedAt])`. The query is
 * platform-scoped to `youtube` because that is the only fetcher in v1
 * (extension point in the cron).
 */
export async function selectYouTubeMetricEligibleResults(
  take: number = METRICS_PAGE_SIZE,
  now: Date = new Date(),
  opts: { includeOlder?: boolean } = {},
): Promise<EligibleMetricResult[]> {
  const cutoff = new Date(now.getTime() - SOCIAL_METRICS_MAX_AGE_MS);
  const rows = await prisma.postJobResult.findMany({
    where: {
      platform: "youtube",
      status: "success",
      externalPostId: { not: null },
      // R59 platform-clients L2: a removed connection's results (set to null
      // on delete) are never read again, so a disconnected channel's numbers
      // stay deleted after Switch account.
      socialConnectionId: { not: null },
      // R77-Y: the social sync's age cap, so the hourly selection (and its
      // Inngest steps) no longer grows with every video ever posted. The daily
      // run (includeOlder) drops it: older videos, checked a day or more ago,
      // sort before the recent ones checked within the hour, so they are read
      // oldest-refreshed first. updatedAt is when the result finished: the
      // metrics stamp is a raw UPDATE that never moves it (youtubeMetricsSync.ts).
      ...(opts.includeOlder
        ? {}
        : { updatedAt: { gte: cutoff } }),
      OR: [
        { metricsCheckedAt: null },
        { metricsCheckedAt: { lt: new Date(now.getTime() - METRICS_MIN_REFRESH_MS) } },
      ],
    },
    select: {
      id: true,
      updatedAt: true,
      externalPostId: true,
      socialConnectionId: true,
      // userId/workspaceId live on the parent job (PostJobResult has neither
      // column itself).
      postJob: { select: { userId: true, workspaceId: true } },
    },
    orderBy: [{ metricsCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }],
    take,
  });

  const eligible: EligibleMetricResult[] = [];
  for (const row of rows) {
    // `externalPostId` is `{ not: null }` in the WHERE, but Prisma still types it
    // `string | null`; narrow defensively and skip anything unexpected rather
    // than assert non-null.
    if (!row.externalPostId || !row.socialConnectionId) {
      continue;
    }
    eligible.push({
      resultId: row.id,
      userId: row.postJob.userId,
      workspaceId: row.postJob.workspaceId,
      platform: "youtube",
      externalPostId: row.externalPostId,
      socialConnectionId: row.socialConnectionId,
      older: row.updatedAt < cutoff,
    });
  }
  return eligible;
}
