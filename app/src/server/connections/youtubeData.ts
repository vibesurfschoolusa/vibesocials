import { prisma } from "@/lib/db";

/**
 * YouTube API Services data handling (2026-11-09, for Google verification).
 *
 * The YouTube data the app keeps: each published video's view, like and
 * comment counts (PostMetric rows, refreshed by youtubePostMetricsSync: hourly
 * for videos finished in the last 60 days, once a day at 08:00 UTC for older
 * ones, so a video that still exists is refreshed well inside 30 days), and,
 * on the SocialConnection, the connected channel's id and title (metadata
 * channelId and channelTitle, the title also as accountIdentifier; written by
 * the YouTube OAuth callback). The title is read again on Connect and on
 * Reconnect, and by the 08:00 UTC run of youtubePostMetricsSync
 * (refreshYouTubeChannelTitles): every connection that is not flagged for
 * reconnect, stalest read first (metadata channelTitleReadAt), as far as the
 * run's quota units go. A title not read for over 30 days (a connection
 * flagged for reconnect that long, or one whose reads keep failing; never read
 * counts from the connect time) is replaced by the neutral label "YouTube
 * channel" until a later read or a Reconnect writes the real one. The title
 * goes with the connection on disconnect.
 * The YouTube Developer Policies require stored statistics to be refreshed or
 * deleted within 30 days, and a user's YouTube data to be deleted when they
 * disconnect (https://developers.google.com/youtube/terms/developer-policies,
 * III.E.4). These two deletions are how the app keeps that promise; the privacy
 * policy states it.
 */

/** Statistics older than this are deleted: YouTube allows 30 days unrefreshed. */
export const YOUTUBE_METRICS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Deletes every stored YouTube statistic not refreshed in 30 days; returns the count. */
export async function purgeStaleYouTubeMetrics(now: Date = new Date()): Promise<number> {
  const result = await prisma.postMetric.deleteMany({
    where: {
      platform: "youtube",
      fetchedAt: { lt: new Date(now.getTime() - YOUTUBE_METRICS_MAX_AGE_MS) },
    },
  });
  return result.count;
}
