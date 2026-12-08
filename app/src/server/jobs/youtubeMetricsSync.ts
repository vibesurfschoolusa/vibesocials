import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import {
  METRICS_PAGE_SIZE,
  METRICS_UNITS_PER_PACIFIC_DAY,
  YOUTUBE_STATS_IDS_PER_CALL,
  selectYouTubeMetricEligibleResults,
  type EligibleMetricResult,
} from "@/server/jobs/metricsScanner";
import { refreshConnectionToken } from "@/server/platforms/connectionRefresh";
import { SOCIAL_METRICS_TIMEOUT_MS } from "@/server/platforms/facebookMetrics";
import { refreshGoogleToken, refreshGoogleTokenEarly } from "@/server/platforms/googleTokens";
import { classifyRateLimit } from "@/server/platforms/rateLimited";
import { fetchYouTubeVideoStatisticsBatch, hasAnyStatistic } from "@/server/platforms/youtubeMetrics";
import { recordYouTubeUnits, youtubeNumbersUnitsSpent } from "@/server/platforms/youtubeQuota";

// Server-only: touches prisma.
//
// 2026-11-01 scale audit (jobs, YouTube metrics): one PAGE of the hourly metrics
// sync (`youtubePostMetricsSync`, inngest-functions.ts, one `sync-page-<i>` step
// per page). The cron used to refresh the newest 100 results globally, one
// `videos.list` call per video, so older videos stopped being refreshed. A page
// now takes the results least recently CHECKED first (metricsScanner.ts),
// groups them per workspace connection, asks for 50 ids per call (1 quota unit
// a call, V9) and stops at the run's unit budget or at the first quota refusal.
//
// STRICTLY read-only w.r.t. posting: it only reads engagement counts, upserts
// `PostMetric` rows and stamps `PostJobResult.metricsCheckedAt`. It never
// touches a result's status or re-publishes anything.

/**
 * In-step time budget of one page. Each page is its own step (its own invocation,
 * capped at 300 s on Vercel); after the budget the page stops between calls and
 * returns what it did, and the next page resumes with the results it did not
 * reach. The budget plus at most one more request (30 s) stays well under the cap.
 * Mirrors RETENTION_BATCH_BUDGET_MS (mediaRetentionBatch.ts).
 */
export const METRICS_PAGE_BUDGET_MS = 150_000;

/**
 * What one page did. Every count is in RESULTS and
 * `attempted = updated + notFound + errors`. SEC: counts only, never a token,
 * an email or a video id (it is a step output, which Inngest persists).
 */
export interface MetricsPageResult {
  /** Results checked and stamped this page (`metricsCheckedAt`). Fewer than a full page ends the run. */
  attempted: number;
  /** Results whose video was found with at least one count and upserted. */
  updated: number;
  /** Video absent from the response (deleted/private) or present with all-null counts: nothing written. */
  notFound: number;
  /** Failed call, workspace without a usable connection, a result of another or removed connection, or failed upsert. */
  errors: number;
  /** `videos.list` calls made = quota units spent (a refused call counts). */
  unitsUsed: number;
  /** YouTube refused a call for quota or rate: no further call this run would succeed. */
  stop: boolean;
  /** R77-Y: of `attempted`, the videos past the 60-day cap (the daily run reads them). */
  older: number;
}

/**
 * R115-Y: the units the job may still spend: the run's `unitsLeft`, and no more
 * than what is left of its share of the Pacific day of `now`.
 */
async function unitsLeftToday(unitsLeft: number, now: Date): Promise<number> {
  if (unitsLeft <= 0) return 0;
  return Math.min(unitsLeft, METRICS_UNITS_PER_PACIFIC_DAY - (await youtubeNumbersUnitsSpent(now)));
}

interface ResolvedConnection {
  /** The connection's id, matched against each result's socialConnectionId. */
  id: string;
  accessToken: string;
  /** Whoever connected this YouTube account; stamped onto the PostMetric row. */
  connectorUserId: string;
}

/**
 * Resolve a workspace's YouTube connection to a usable access token, or null
 * when it is unavailable (gone, flagged `needsReconnect`, refresh failed).
 *
 * Cached for the page (`cache`): a workspace with several videos loads the
 * connection and refreshes the token once, and one workspace's reconnect or
 * refresh failure skips all its results without re-hitting the DB or Google.
 * Team Workspaces (Task 5): keyed by workspaceId (the shared connection), NOT
 * userId, since the post's creator may not be who connected the platform.
 */
async function resolveConnection(
  workspaceId: string,
  cache: Map<string, ResolvedConnection | null>,
): Promise<ResolvedConnection | null> {
  const cached = cache.get(workspaceId);
  if (cached !== undefined) {
    return cached;
  }

  let resolved: ResolvedConnection | null = null;
  try {
    const connection = await prisma.socialConnection.findUnique({
      where: { workspaceId_platform: { workspaceId, platform: "youtube" } },
    });
    // Skip a gone (disconnected) or `needsReconnect`-flagged connection - do NOT
    // push a known-bad token through refresh.
    if (connection && !connection.needsReconnect) {
      // R23 client-journey L1: a token in its last 5 minutes is refreshed too
      // (real clock); a failed early refresh goes on with the stored token.
      const active = await refreshGoogleTokenEarly(connection, (stored) => {
        // Shared Google refresh: writes ONLY accessToken/expiry, NEVER
        // refreshToken (see googleTokens.ts). May throw + mark needsReconnect on
        // invalid_grant - caught here so the token stays null.
        // 2026-11-01 scale audit (jobs, token refresh): under the per-connection
        // lock, so a publish or the health sweep refreshing the same connection
        // at once is serialized, and a refresh that finished first is reused
        // instead of repeated.
        return refreshConnectionToken(stored, (current) => refreshGoogleToken(current));
      });
      if (active.accessToken) {
        resolved = { id: connection.id, accessToken: active.accessToken, connectorUserId: active.userId };
      }
    }
  } catch (error) {
    logger.error("[Inngest] YouTube metrics: connection resolve failed (skipping workspace)", {
      workspaceId,
      error,
    });
    resolved = null;
  }

  cache.set(workspaceId, resolved);
  return resolved;
}

/**
 * Run one page of the sync.
 *
 * @param opts.unitsLeft quota units the run may still spend. Calls stop when it is
 *   used up, and with 0 left nothing is even selected.
 * @param opts.now the instant this page treats as "now" (selection cutoff, the
 *   `metricsCheckedAt` stamp and `PostMetric.fetchedAt`); defaults to the clock.
 * @param opts.includeOlder the daily run: also videos past the 60-day cap (R77-Y).
 *
 * Every result the page ATTEMPTED is stamped with `metricsCheckedAt = now` in one
 * statement at the end - found, not found or failed alike - so a video that
 * can never produce a metric (deleted, private, workspace disconnected) goes to
 * the back of the line instead of sorting first on every run. NOT stamped, so
 * they stay the stalest for the next run: results the unit/time budget did not
 * reach, and the chunk YouTube refused for quota or rate (it was never checked).
 * If the page crashes before the stamp, the whole page is selected again and
 * redone; the upsert is idempotent (keyed on (platform, externalPostId)).
 *
 * Isolated per workspace and per video: one workspace's missing connection, one
 * failed call or one failed upsert never sinks the page. An unexpected database
 * error on the select or the stamp does throw, and Inngest retries the step.
 *
 * v1 = YouTube ONLY. The selector is platform-scoped to `youtube` and this loop
 * assumes YouTube. EXTENSION POINT: to add a platform, implement a per-platform
 * batch fetcher with the same best-effort contract as
 * `fetchYouTubeVideoStatisticsBatch`, widen the selector's platform filter, and
 * branch on `item.platform` below. X (paid API tiers), Google Business Profile
 * (no per-post insight API) and LinkedIn personal shares (expose little) are
 * intentionally out of scope for v1 (spec §7.3).
 */
export async function syncYouTubeMetricsPage(opts: {
  unitsLeft: number;
  now?: Date;
  includeOlder?: boolean;
}): Promise<MetricsPageResult> {
  const result: MetricsPageResult = {
    attempted: 0,
    updated: 0,
    notFound: 0,
    errors: 0,
    unitsUsed: 0,
    stop: false,
    older: 0,
  };
  if (opts.unitsLeft <= 0) {
    return result;
  }

  const now = opts.now ?? new Date();
  // R115-Y: at the day's share the job stops until midnight Pacific, leaving
  // the rest of YouTube's units to covers and connects.
  const unitsLeft = await unitsLeftToday(opts.unitsLeft, now);
  if (unitsLeft <= 0) {
    return result;
  }
  const eligible = await selectYouTubeMetricEligibleResults(METRICS_PAGE_SIZE, now, {
    includeOlder: opts.includeOlder ?? false,
  });
  if (eligible.length === 0) {
    return result;
  }

  // Group per workspace connection, in the order of each workspace's stalest
  // result, so the budget is spent on the stalest videos first.
  const byWorkspace = new Map<string, EligibleMetricResult[]>();
  for (const item of eligible) {
    const group = byWorkspace.get(item.workspaceId);
    if (group) {
      group.push(item);
    } else {
      byWorkspace.set(item.workspaceId, [item]);
    }
  }

  const startedAt = Date.now();
  const connections = new Map<string, ResolvedConnection | null>();
  const attemptedIds: string[] = [];
  // Checked before each call, and before resolving a workspace's connection (a
  // token refresh is not worth doing for a call that will not be made).
  const budgetSpent = () =>
    result.unitsUsed >= unitsLeft || Date.now() - startedAt >= METRICS_PAGE_BUDGET_MS;

  workspaces: for (const [workspaceId, group] of byWorkspace) {
    if (budgetSpent()) {
      break;
    }
    const connection = await resolveConnection(workspaceId, connections);
    // R59 platform-clients L2: only results published through the workspace's
    // current connection are read, as socialMetricsSync does. After Switch
    // account an old channel's video read with the new token would bring back
    // the numbers the disconnect deleted.
    const items = connection ? group.filter((item) => item.socialConnectionId === connection.id) : [];
    const skipped = connection ? group.filter((item) => item.socialConnectionId !== connection.id) : group;
    if (skipped.length > 0) {
      // No call to make, but the attempt is recorded so these results do not
      // sort first on every run and starve the rest.
      result.errors += skipped.length;
      attemptedIds.push(...skipped.map((item) => item.resultId));
    }
    if (!connection) {
      continue;
    }

    for (let from = 0; from < items.length; from += YOUTUBE_STATS_IDS_PER_CALL) {
      if (budgetSpent()) {
        break workspaces;
      }

      const chunk = items.slice(from, from + YOUTUBE_STATS_IDS_PER_CALL);
      const fetched = await fetchYouTubeVideoStatisticsBatch(
        chunk.map((item) => item.externalPostId),
        connection.accessToken,
      );
      result.unitsUsed += 1;

      if (!fetched.ok) {
        if (fetched.quotaExceeded) {
          // The whole project's quota (or rate) is gone: every further call is
          // refused too. This chunk was never checked, so it is not stamped.
          result.stop = true;
          break workspaces;
        }
        result.errors += chunk.length;
        attemptedIds.push(...chunk.map((item) => item.resultId));
        continue;
      }

      for (const item of chunk) {
        attemptedIds.push(item.resultId);
        const video = fetched.byId.get(item.externalPostId);
        // Absent from the response (deleted/private) OR present but carrying no
        // parseable statistics: do NOT overwrite a prior good snapshot with
        // all-null counts - leave the last-known metric intact (review Minor
        // #2/#5; being found alone doesn't prove there's data).
        if (!video || !hasAnyStatistic(video.stats)) {
          result.notFound += 1;
          continue;
        }

        try {
          // NOTE (review Minor #1, deferred): views/likes/comments are stored as
          // 32-bit Int. A count exceeding 2,147,483,647 would fail the write (and
          // be counted as an item error below). Not reachable for this app's
          // audience; widen these columns to BigInt if it ever serves channels
          // with billions of views (also convert bigint->Number at the DTO).
          await prisma.postMetric.upsert({
            where: {
              platform_externalPostId: {
                platform: "youtube",
                externalPostId: item.externalPostId,
              },
            },
            create: {
              // Team Workspaces (Task 5): stamped from the CONNECTION's connector
              // (whoever connected this YouTube account) rather than the post's
              // creator - see EligibleMetricResult.userId's doc comment
              // (metricsScanner.ts) for the "legacy compat" rationale.
              userId: connection.connectorUserId,
              workspaceId: item.workspaceId,
              platform: "youtube",
              externalPostId: item.externalPostId,
              postJobResultId: item.resultId,
              views: video.stats.views,
              likes: video.stats.likes,
              comments: video.stats.comments,
              // videos.list statistics does not expose shareCount -> null (never 0).
              shares: null,
              raw: video.raw as Prisma.InputJsonValue,
              fetchedAt: now,
            },
            update: {
              userId: connection.connectorUserId,
              postJobResultId: item.resultId,
              views: video.stats.views,
              likes: video.stats.likes,
              comments: video.stats.comments,
              shares: null,
              raw: video.raw as Prisma.InputJsonValue,
              fetchedAt: now,
            },
          });
          result.updated += 1;
        } catch (error) {
          result.errors += 1;
          logger.error("[Inngest] YouTube metrics: failed to sync item", {
            resultId: item.resultId,
            externalPostId: item.externalPostId,
            error,
          });
        }
      }
    }
  }

  await recordYouTubeUnits(result.unitsUsed, "numbers", now);

  if (attemptedIds.length > 0) {
    // Raw UPDATE, not `updateMany`: Prisma's `@updatedAt` would bump
    // PostJobResult.updatedAt on every hourly stamp, and publish-health
    // (/api/insights/publish-health) reads that column as "when the result
    // finished" - every old success would re-enter its window. Only
    // metricsCheckedAt changes here. The bound Date is a timestamptz while the
    // column is timestamp(3) holding UTC wall-clock time, so it is converted AT
    // TIME ZONE 'UTC' (see claimDueScheduledJobs, scheduledScanner.ts).
    await prisma.$executeRaw`
      UPDATE "PostJobResult"
      SET "metricsCheckedAt" = (${now}::timestamptz AT TIME ZONE 'UTC')
      WHERE "id" = ANY(${attemptedIds}::text[])`;
  }
  result.attempted = attemptedIds.length;
  const attemptedSet = new Set(attemptedIds);
  result.older = eligible.filter((item) => item.older && attemptedSet.has(item.resultId)).length;
  return result;
}

/** What one channel-title refresh did. Counts only (a step output Inngest keeps). */
export interface ChannelTitleResult {
  /** YouTube connections whose title was asked for. */
  connections: number;
  /** Titles read and written back, with when they were read. */
  updated: number;
  /** Calls that failed or answered for another channel: the old title stays. */
  failed: number;
  /** Connections flagged for over 30 days whose title was replaced by the neutral label. */
  cleared: number;
  /** channels.list calls made = quota units spent (a refused call counts). */
  unitsUsed: number;
  /** YouTube refused a call for quota or rate: no further call is made. */
  stop: boolean;
}

/** R85 fix 1: what a connection flagged for over 30 days shows instead of its channel's title. */
export const YOUTUBE_NEUTRAL_CHANNEL_LABEL = "YouTube channel";

/** A title not read again for this long is gone (YouTube's 30-day rule, youtubeData.ts). */
const CHANNEL_TITLE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const YOUTUBE_CHANNELS_MINE_URL = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true";

/** The channel's id and title from a channels.list answer, or null. */
async function readOwnChannel(accessToken: string): Promise<
  { ok: true; id: string | null; title: string | null } | { ok: false; quota: boolean }
> {
  try {
    const response = await fetchWithinLimit(
      YOUTUBE_CHANNELS_MINE_URL,
      { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
      SOCIAL_METRICS_TIMEOUT_MS,
    );
    if (!response.ok) {
      const limited = await classifyRateLimit("youtube", response);
      void response.body?.cancel().catch(() => {});
      // Status only: the body may echo request context.
      logger.warn("[Inngest] YouTube channel title: channels.list refused", { status: response.status });
      return { ok: false, quota: limited !== null };
    }
    const item = ((await response.json()) as { items?: { id?: unknown; snippet?: { title?: unknown } }[] } | null)
      ?.items?.[0];
    return {
      ok: true,
      id: typeof item?.id === "string" ? item.id : null,
      title: typeof item?.snippet?.title === "string" && item.snippet.title.trim() ? item.snippet.title : null,
    };
  } catch (error) {
    logger.warn("[Inngest] YouTube channel title: channels.list failed", { error });
    return { ok: false, quota: false };
  }
}

/**
 * R85: the daily run reads each YouTube connection's channel title again
 * (channels.list mine=true, 1 quota unit), so the stored title (metadata
 * channelTitle and accountIdentifier, see youtubeData.ts) is never more than a
 * day old, as YouTube's 30-day rule asks. The stalest first (metadata
 * channelTitleReadAt; never read = stalest), so the units left each day reach
 * every connection in turn. Within the run's units and the page time budget.
 * A failed call, a refused token or an answer for another channel leaves the
 * old title and is not an error for the run; a token that is gone is left to
 * the connection-health path (resolveConnection skips it).
 *
 * A title not read for over 30 days (flagged for reconnect that long, or never
 * read successfully in that time) is replaced by YOUTUBE_NEUTRAL_CHANNEL_LABEL,
 * with no call and no unit; a later read or a Reconnect writes the real one back.
 *
 * R86: every write is decided on the row as it is just before the write
 * (writeTitleFields), never on the step's first load: a token refresh during
 * the step moves updatedAt, and a guard on the first load's value matched no
 * row, so a failing channel's title was never cleared.
 */
/** The row as writeTitleFields reads it just before a write. */
type TitleRow = {
  needsReconnect: boolean;
  refreshFailedAt: Date | null;
  accountIdentifier: string;
  metadata: unknown;
  updatedAt: Date;
  createdAt: Date;
};

/** Tries per write: each lost guard means another writer (a token refresh) went first. */
const TITLE_WRITE_ATTEMPTS = 3;

/**
 * R86: read the row, let `decide` choose the fields from it (or nothing), and
 * write them guarded on the updatedAt just read. A write that loses the guard
 * reads the row again and decides again, so it always acts on the row as it is
 * now: a token written meanwhile is kept (only accountIdentifier and metadata
 * are written, merged into the metadata just read), a Reconnect's newer title
 * is seen by `decide`, and a Disconnect leaves nothing to write (updateMany
 * never creates a row).
 */
async function writeTitleFields(
  id: string,
  decide: (row: TitleRow) => { accountIdentifier: string; metadata: Record<string, unknown> } | null,
): Promise<boolean> {
  for (let attempt = 0; attempt < TITLE_WRITE_ATTEMPTS; attempt++) {
    const row = await prisma.socialConnection.findUnique({
      where: { id },
      select: {
        needsReconnect: true,
        refreshFailedAt: true,
        accountIdentifier: true,
        metadata: true,
        updatedAt: true,
        createdAt: true,
      },
    });
    if (!row) return false;
    const data = decide(row);
    if (!data) return false;
    const { count } = await prisma.socialConnection.updateMany({
      where: { id, platform: "youtube", updatedAt: row.updatedAt },
      data: { accountIdentifier: data.accountIdentifier, metadata: data.metadata as Prisma.InputJsonValue },
    });
    if (count > 0) return true;
  }
  return false;
}

export async function refreshYouTubeChannelTitles(opts: { unitsLeft: number; now?: Date }): Promise<ChannelTitleResult> {
  const result: ChannelTitleResult = { connections: 0, updated: 0, failed: 0, cleared: 0, unitsUsed: 0, stop: false };
  const now = opts.now ?? new Date();
  const rows = await prisma.socialConnection.findMany({
    where: { platform: "youtube" },
    select: {
      id: true,
      workspaceId: true,
      needsReconnect: true,
      refreshFailedAt: true,
      accountIdentifier: true,
      metadata: true,
      updatedAt: true,
      createdAt: true,
    },
    orderBy: { id: "asc" },
  });
  const metadataOf = (row: { metadata: unknown }) => (row.metadata ?? {}) as Record<string, unknown>;
  const readAt = (row: { metadata: unknown }) => {
    const value = metadataOf(row).channelTitleReadAt;
    const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return Number.isNaN(time) ? null : time;
  };
  /** Connections whose title YouTube confirmed this run (written or not): never cleared this run. */
  const readNow = new Set<string>();

  // R115-Y: from the numbers job's share of the Pacific day too.
  const unitsLeft = await unitsLeftToday(opts.unitsLeft, now);
  if (unitsLeft > 0) {
    const due = rows
      .filter((row) => !row.needsReconnect)
      .sort((a, b) => (readAt(a) ?? -Infinity) - (readAt(b) ?? -Infinity));
    const startedAt = Date.now();
    const tokens = new Map<string, ResolvedConnection | null>();
    for (const loaded of due) {
      const { workspaceId } = loaded;
      if (result.unitsUsed >= unitsLeft || Date.now() - startedAt >= METRICS_PAGE_BUDGET_MS) break;
      try {
        const connection = await resolveConnection(workspaceId, tokens);
        if (!connection) continue;

        result.connections += 1;
        result.unitsUsed += 1;
        const answer = await readOwnChannel(connection.accessToken);
        if (!answer.ok) {
          result.failed += 1;
          if (answer.quota) {
            result.stop = true;
            break;
          }
          continue;
        }
        const title = answer.title;
        if (!title) {
          result.failed += 1;
          continue;
        }
        // YouTube just confirmed this channel's title: never cleared this run,
        // even if the write below loses every try (R86 fix round 1).
        readNow.add(connection.id);
        let otherChannel = false;
        const written = await writeTitleFields(connection.id, (row) => {
          const metadata = metadataOf(row);
          // Never write another channel's title onto this connection.
          if (typeof metadata.channelId === "string" && answer.id !== metadata.channelId) {
            otherChannel = true;
            return null;
          }
          // A Reconnect (or another read) wrote the title after this step loaded the row: its title stays.
          if (readAt(row) !== readAt(loaded)) return null;
          // The read time is written even when the title is the same: it orders tomorrow's reads.
          return {
            accountIdentifier: title,
            metadata: { ...metadata, channelTitle: title, channelTitleReadAt: now.toISOString() },
          };
        });
        if (otherChannel) {
          // The answer was another channel's: nothing about this one was confirmed.
          // Google tokens are shared per Google account (googleAccount.ts), so a
          // token answering for another channel is named here to be traceable.
          logger.warn("[Inngest] YouTube channel title: the sign-in answered for another channel", {
            connectionId: connection.id,
            workspaceId,
          });
          readNow.delete(connection.id);
          result.failed += 1;
          continue;
        }
        if (written) result.updated += 1;
      } catch (error) {
        result.failed += 1;
        logger.warn("[Inngest] YouTube channel title: refresh failed (title kept)", { workspaceId, error });
      }
    }
    await recordYouTubeUnits(result.unitsUsed, "numbers", now);
  }

  // Then every title not read for over 30 days goes, whatever the reason: a
  // connection flagged that long (refreshFailedAt; no flag time counts as old),
  // or one whose reads keep failing (its last read, or its connect time when it
  // was never read). No call and no unit, so it happens with no units left too.
  const tooOld = (time: number | null | undefined) => now.getTime() - (time ?? 0) > CHANNEL_TITLE_MAX_AGE_MS;
  /** The neutral label's fields when the row's title is due to go, else null. */
  const clearing = (row: TitleRow) => {
    const flaggedTooLong = row.needsReconnect && tooOld(row.refreshFailedAt?.getTime());
    const unreadTooLong = tooOld(readAt(row) ?? row.createdAt.getTime());
    if (!flaggedTooLong && !unreadTooLong) return null;
    const metadata = metadataOf(row);
    if (
      row.accountIdentifier === YOUTUBE_NEUTRAL_CHANNEL_LABEL &&
      (metadata.channelTitle === undefined || metadata.channelTitle === YOUTUBE_NEUTRAL_CHANNEL_LABEL)
    ) {
      return null;
    }
    return {
      accountIdentifier: YOUTUBE_NEUTRAL_CHANNEL_LABEL,
      metadata: { ...metadata, channelTitle: YOUTUBE_NEUTRAL_CHANNEL_LABEL },
    };
  };
  for (const row of rows) {
    // Rows the first load shows as fine are left alone; the others are decided again just before the write.
    if (readNow.has(row.id) || !clearing(row)) continue;
    try {
      if (await writeTitleFields(row.id, clearing)) result.cleared += 1;
    } catch (error) {
      logger.warn("[Inngest] YouTube channel title: clearing an unread title failed", { workspaceId: row.workspaceId, error });
    }
  }
  return result;
}
