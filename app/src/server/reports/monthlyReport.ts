import type { Platform } from "@prisma/client";

import { billingFieldsSelect } from "@/lib/billing";
import { countPostsOnce, type PairableJob } from "@/lib/countOnce";
import { prisma } from "@/lib/db";
import {
  REPORT_POST_MAX,
  monthBounds,
  reportCaption,
  reportNumbersOf,
  shiftMonth,
  summarizeListingMonth,
  summarizePostNumbers,
  type MonthlyReport,
  type ReportPost,
} from "@/lib/monthlyReport";
import { planIncludes } from "@/lib/planFeatures";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { platformPostUrl } from "@/lib/platformPostUrl";
import { METRIC_PLATFORMS } from "@/lib/postsDto";
import { storyPlatformsOf } from "@/lib/storyPlacement";
import { withOperatorOwnership } from "@/lib/workspaceStatus";

/**
 * Monthly report (18a): one workspace's month, built on request from what the
 * app already stores. Reads only; calls no platform.
 *
 * "Published at" is PostJobResult.updatedAt of a `success` result: the moment
 * the result finished, as publish-health reads it. Every later write to a
 * result that must not move it (the metrics syncs, the workspace heal) is a
 * raw UPDATE that leaves updatedAt alone.
 *
 * F6: a Feed and Story post is two jobs, the Story naming its feed job
 * (PostJob.storyOfPostJobId). When both published in the month they are one
 * post: counted once, listed once with the feed and the Story platforms. A
 * Story whose feed job is gone or published in another month stands alone.
 *
 * Every query carries the workspace id, and the result queries the month's
 * range. Rows are also checked against the workspace after they are read, so
 * nothing of another workspace can reach the object even if a filter slipped.
 */

function platformIndex(platform: Platform): number {
  return PLATFORM_ORDER.indexOf(platform);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Results grouped as posts per platform, in the app's platform order: each
 * platform's jobs counted once, a Feed and Story pair once (countPostsOnce).
 */
function postsPerPlatform(
  results: { platform: Platform; postJobId: string; postJob: { storyOfPostJobId: string | null } | null }[],
): { platform: string; count: number }[] {
  const jobsByPlatform = new Map<Platform, PairableJob[]>();
  for (const r of results) {
    const jobs = jobsByPlatform.get(r.platform) ?? [];
    jobs.push({ id: r.postJobId, storyOfPostJobId: r.postJob?.storyOfPostJobId ?? null });
    jobsByPlatform.set(r.platform, jobs);
  }
  return [...jobsByPlatform.entries()]
    .sort(([a], [b]) => platformIndex(a) - platformIndex(b))
    .map(([platform, jobs]) => ({ platform: platformLabel(platform), count: countPostsOnce(jobs) }));
}

export async function buildMonthlyReport(
  workspaceId: string,
  month: string,
  now: Date,
): Promise<MonthlyReport> {
  const { start, end } = monthBounds(month);
  const inMonth = { gte: start, lt: end };
  const isInMonth = (date: Date) => date >= start && date < end;

  const row = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    // P1: the plan columns too, only with billing on.
    select: { name: true, logoUrl: true, ...billingFieldsSelect() },
  });
  // R93-F: billed by hand (an operator among the owners) is never ended.
  const workspace = row ? await withOperatorOwnership(workspaceId, row, now) : null;

  // R88-N: posts per platform, a Feed and Story pair counted once on each
  // platform, as "Posts published" beside it counts it once. Rows (platform,
  // job id, pair link) on the [workspaceId, updatedAt] index publish-health
  // uses: the result's own workspace id, no join over PostJob to filter.
  const succeededResults = await prisma.postJobResult.findMany({
    where: { workspaceId, status: "success", updatedAt: inMonth },
    select: { platform: true, postJobId: true, postJob: { select: { storyOfPostJobId: true } } },
  });
  const succeeded = postsPerPlatform(succeededResults);

  // Posts that did not publish, per platform, a Feed and Story pair counted
  // once (R5-client-journey L2): the report says "posts", so it counts posts,
  // not results. Rows, as a month's failures are few.
  const failedResults = await prisma.postJobResult.findMany({
    where: { workspaceId, status: "failed", updatedAt: inMonth },
    select: { platform: true, postJobId: true, postJob: { select: { storyOfPostJobId: true } } },
  });
  const failed = postsPerPlatform(failedResults);

  const publishedInMonth = { some: { workspaceId, status: "success" as const, updatedAt: inMonth } };
  const jobCount = await prisma.postJob.count({
    where: { workspaceId, results: publishedInMonth },
  });

  // The 200 most recently published posts. A post has at most one result per
  // platform, so the newest 200 x (number of platforms) successes always
  // contain them, and this read stays bounded however busy the month was.
  const recent = jobCount
    ? await prisma.postJobResult.findMany({
        where: { workspaceId, status: "success", updatedAt: inMonth },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: REPORT_POST_MAX * PLATFORM_ORDER.length,
        select: { postJobId: true },
      })
    : [];
  const postIds = Array.from(new Set(recent.map((r) => r.postJobId))).slice(0, REPORT_POST_MAX);

  const jobs = postIds.length
    ? (
        await prisma.postJob.findMany({
          where: { id: { in: postIds }, workspaceId },
          select: {
            id: true,
            workspaceId: true,
            baseCaption: true,
            publishMetadata: true,
            storyOfPostJobId: true,
            // Null for a post without a file (2026-11-10): no picture, not a removed one.
            mediaItemId: true,
            mediaItem: {
              select: { baseCaption: true, storageLocation: true, mimeType: true, deletedAt: true },
            },
            // One per platform at most. Filtered to this month's successes below.
            results: {
              select: {
                platform: true,
                status: true,
                externalPostId: true,
                externalPostUrl: true,
                updatedAt: true,
              },
            },
          },
        })
      ).filter((row) => row.workspaceId === workspaceId)
    : [];

  // F6: the pairs that published in the month count once.
  const storyRows = jobCount
    ? await prisma.postJob.findMany({
        where: { workspaceId, storyOfPostJobId: { not: null }, results: publishedInMonth },
        select: { storyOfPostJobId: true },
      })
    : [];
  const feedIds = Array.from(
    new Set(storyRows.map((row) => row.storyOfPostJobId).filter((id): id is string => Boolean(id))),
  );
  const pairCount = feedIds.length
    ? await prisma.postJob.count({ where: { workspaceId, id: { in: feedIds }, results: publishedInMonth } })
    : 0;
  const postCount = jobCount - pairCount;

  const published = jobs.map((row) => ({
    row,
    results: row.results
      .filter((r) => r.status === "success" && isInMonth(r.updatedAt))
      .sort((a, b) => platformIndex(a.platform) - platformIndex(b.platform)),
  }));

  const photoCounts = jobs.length
    ? await prisma.postJobMedia.groupBy({
        by: ["postJobId"],
        where: { postJobId: { in: jobs.map((row) => row.id) } },
        _count: { _all: true },
      })
    : [];
  const photoCountById = new Map(photoCounts.map((row) => [row.postJobId, row._count._all]));

  // The numbers: one query for every listed result, joined as GET /api/posts
  // joins them, by (platform, externalPostId).
  const metricResults = published.flatMap(({ results }) =>
    results.filter((r) => METRIC_PLATFORMS.includes(r.platform) && r.externalPostId),
  );
  const metricRows = metricResults.length
    ? await prisma.postMetric.findMany({
        where: {
          workspaceId,
          platform: { in: Array.from(new Set(metricResults.map((r) => r.platform))) },
          externalPostId: { in: Array.from(new Set(metricResults.map((r) => r.externalPostId as string))) },
        },
        select: {
          workspaceId: true,
          platform: true,
          externalPostId: true,
          views: true,
          likes: true,
          comments: true,
          shares: true,
          clicks: true,
          saves: true,
        },
      })
    : [];
  const metricKey = (platform: string, id: string) => `${platform}:${id}`;
  const metricByPost = new Map(
    metricRows
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => [metricKey(row.platform, row.externalPostId), row]),
  );

  const entries: (ReportPost & { id: string; storyOfPostJobId: string | null })[] = published
    .filter(({ results }) => results.length > 0)
    .map(({ row, results }) => {
      const stories = storyPlatformsOf(row.publishMetadata) as Platform[];
      const media = row.mediaItem;
      return {
        id: row.id,
        storyOfPostJobId: row.storyOfPostJobId ?? null,
        publishedAt: new Date(Math.max(...results.map((r) => r.updatedAt.getTime()))).toISOString(),
        caption: reportCaption(row.baseCaption ?? media?.baseCaption ?? ""),
        // A file the retention sweep removed has no picture left to show.
        media: media && !media.deletedAt ? { url: media.storageLocation, mimeType: media.mimeType } : null,
        mediaCount: row.mediaItemId === null ? 0 : (photoCountById.get(row.id) ?? 1),
        platforms: results.map((r) => {
          const story = stories.includes(r.platform);
          const metric = r.externalPostId ? metricByPost.get(metricKey(r.platform, r.externalPostId)) : undefined;
          const numbers = reportNumbersOf(r.platform, metric);
          return {
            platform: platformLabel(r.platform),
            story,
            // Exactly as the Activity card decides it (post-job-card.tsx).
            url: platformPostUrl(r.platform, r.externalPostId, r.externalPostUrl, { story }),
            numbers,
          };
        }),
      };
    });

  // F6: a listed Story whose feed post is listed too joins that post's entry:
  // each platform's feed result, then its Story; the later of the two times.
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const labelOrder = PLATFORM_ORDER.map(platformLabel);
  const order = (p: { platform: string; story: boolean }) => labelOrder.indexOf(p.platform) * 2 + (p.story ? 1 : 0);
  const joined = new Set<string>();
  for (const entry of entries) {
    const feed = entry.storyOfPostJobId ? entryById.get(entry.storyOfPostJobId) : undefined;
    if (!feed || feed === entry) continue;
    feed.platforms = [...feed.platforms, ...entry.platforms].sort((a, b) => order(a) - order(b));
    if (entry.publishedAt > feed.publishedAt) feed.publishedAt = entry.publishedAt;
    // Tagged from the link: both halves went out this month, whatever platforms they reached.
    feed.feedAndStory = true;
    joined.add(entry.id);
  }
  const posts = entries
    .filter((entry) => !joined.has(entry.id))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.id.localeCompare(b.id));

  return {
    month,
    workspaceName: workspace?.name ?? "",
    // P1: a saved logo shows (in Reports, the client's report and the email) only where the plan includes it.
    logoUrl: workspace && planIncludes(workspace, "monthlyReportEmail", process.env, now) ? workspace.logoUrl : null,
    inProgress: now.toISOString().slice(0, 7) === month,
    postCount,
    posts: posts.map((post) => ({
      publishedAt: post.publishedAt,
      caption: post.caption,
      media: post.media,
      mediaCount: post.mediaCount,
      platforms: post.platforms,
      ...(post.feedAndStory ? { feedAndStory: true } : {}),
    })),
    totals: { resultsByPlatform: succeeded, numbers: summarizePostNumbers(posts) },
    listing: await readListing(workspaceId, month, now),
    failed,
  };
}

/**
 * The current listing's month, as GET /api/insights/listing-metrics finds the
 * listing: the Google connection's chosen locationName. Rows of a listing
 * chosen before never mix in. At most two months of rows (about 62).
 */
async function readListing(workspaceId: string, month: string, now: Date) {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform: "google_business_profile" } },
    select: { metadata: true },
  });
  const metadata =
    connection?.metadata && typeof connection.metadata === "object" && !Array.isArray(connection.metadata)
      ? (connection.metadata as Record<string, unknown>)
      : {};
  const locationName = nonEmptyString(metadata.locationName);
  if (!locationName) return null;

  const rows = await prisma.locationMetricDaily.findMany({
    where: {
      workspaceId,
      locationName,
      day: { gte: monthBounds(shiftMonth(month, -1)).start, lt: monthBounds(month).end },
    },
    select: {
      workspaceId: true,
      locationName: true,
      day: true,
      searchViews: true,
      mapsViews: true,
      calls: true,
      directionRequests: true,
      websiteClicks: true,
    },
  });
  return summarizeListingMonth(
    rows.filter((row) => row.workspaceId === workspaceId && row.locationName === locationName),
    month,
    now,
  );
}
