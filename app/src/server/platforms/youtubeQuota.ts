import { prisma } from "@/lib/db";
import { exhaustFixedWindow } from "@/lib/rateLimit";
import { notifyOperator } from "@/server/notifications/operatorNotice";

import { nextPacificMidnight, pacificDayKey } from "./rateLimited";

// 2026-11-01 scale audit (platform limits): YouTube `videos.insert` has its own
// bucket, separate from the general 10,000-unit quota, and it resets at midnight
// Pacific Time. Counting our own uploads lets a job defer to the reset instead
// of spending an upload (and a download of the video) that Google will refuse.

/**
 * Default `videos.insert` calls per day: "videos.insert has its own bucket of
 * 100 calls/day". Source: https://developers.google.com/youtube/v3/determine_quota_cost
 * Override with YOUTUBE_DAILY_UPLOAD_LIMIT (an approved quota extension raises it).
 */
export const DEFAULT_YOUTUBE_DAILY_UPLOAD_LIMIT = 100;

const YOUTUBE_DAILY_UPLOAD_LIMIT_ENV = "YOUTUBE_DAILY_UPLOAD_LIMIT";

/**
 * Uploads allowed per Pacific day: an integer >= 0 from YOUTUBE_DAILY_UPLOAD_LIMIT.
 * A missing or invalid value gives the default; `0` disables YouTube uploads.
 */
export function youtubeDailyUploadLimit(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[YOUTUBE_DAILY_UPLOAD_LIMIT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_YOUTUBE_DAILY_UPLOAD_LIMIT;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) ? limit : DEFAULT_YOUTUBE_DAILY_UPLOAD_LIMIT;
}

/** One counter per Pacific day, so it rolls over exactly when Google's quota does. */
function uploadKey(now: Date): string {
  return `quota:youtube:videos.insert:${pacificDayKey(now)}`;
}

/**
 * R115-Y: the operator hears when the day's uploads or units reach this share
 * of their allowance, while there is still time to act before posts wait.
 */
const NOTICE_SHARE = 0.8;

/**
 * Add `by` to a Pacific day's counter in the limiter's store (RateLimitEntry,
 * as consumeFixedWindow does) and return the new count; null when the store
 * failed, which callers treat as "not counted" (fail open, never throw).
 */
async function addToPacificDay(key: string, by: number, now: Date): Promise<number | null> {
  try {
    const entry = await prisma.rateLimitEntry.upsert({
      where: { key },
      create: { key, count: by, expiresAt: nextPacificMidnight(now) },
      update: { count: { increment: by } },
    });
    return entry.count;
  } catch (error) {
    console.error("[youtubeQuota] store error, not counted", error);
    return null;
  }
}

/**
 * R115-Y item 1: a YouTube post has to wait for the reset. The uploads are the
 * whole app's, so it is the operator's to act on; notifyOperator's caps keep
 * it to one an hour and four a day however many posts wait.
 */
async function noticeUploadsWaiting(limit: number, resetAt: Date, now: Date): Promise<void> {
  await notifyOperator("youtube-upload-waiting", "YouTube posts are waiting for YouTube's daily uploads", [
    `Pacific day ${pacificDayKey(now)}: the app's YouTube uploads for the day are used up (YOUTUBE_DAILY_UPLOAD_LIMIT, ${limit}), or Google refused an upload for its quota.`,
    `YouTube posts wait until ${resetAt.toISOString()} (midnight Pacific). A post that has to wait three times fails, and its owner reads that YouTube's daily limit is reached.`,
    "What to do: docs/OPERATING.md, YouTube's daily allowances. One busy day can wait; if this comes again, ask Google for a higher YouTube quota.",
  ]);
}

/**
 * Take one of today's `videos.insert` slots. Denied once the day's budget is
 * used up, with the instant the budget resets (the next midnight Pacific).
 *
 * A store error fails OPEN, like the limiter (rateLimit.ts): Google's own 403
 * is classified anyway (rateLimited.ts), so a counter outage cannot block
 * publishing. A limit of 0 is decided here and never touches the store, so the
 * switch holds even when the store is down.
 */
export async function consumeYouTubeUploadSlot(
  now: Date = new Date(),
): Promise<{ allowed: true } | { allowed: false; resetAt: Date }> {
  const resetAt = nextPacificMidnight(now);
  const limit = youtubeDailyUploadLimit();
  // Switched off on purpose: the operator set it, so no notice either.
  if (limit === 0) return { allowed: false, resetAt };

  const count = await addToPacificDay(uploadKey(now), 1, now);
  if (count === null) return { allowed: true };
  if (count > limit) {
    await noticeUploadsWaiting(limit, resetAt, now);
    return { allowed: false, resetAt };
  }
  // The one upload that reaches the share sends it (the count is atomic), so
  // it is one notice a day.
  if (count === Math.ceil(limit * NOTICE_SHARE)) {
    await notifyOperator("youtube-uploads-high", `YouTube uploads: ${count} of today's ${limit} used`, [
      `Pacific day ${pacificDayKey(now)}: ${count} of ${limit} YouTube uploads used (YOUTUBE_DAILY_UPLOAD_LIMIT). The uploads are the whole app's, for every client together, and come back at ${resetAt.toISOString()} (midnight Pacific).`,
      "Past the limit, YouTube posts wait for midnight Pacific, and a post that has to wait three times fails.",
      "What to do: docs/OPERATING.md, YouTube's daily allowances. If this comes on ordinary days, ask Google for a higher YouTube quota now: it takes weeks.",
    ]);
  }
  return { allowed: true };
}

/**
 * Google said the quota is gone (`quotaExceeded`): mark today's budget used up
 * so the other jobs defer to the reset without each spending a failed upload.
 * Store errors are swallowed.
 */
export async function exhaustYouTubeUploadBudget(now: Date = new Date()): Promise<void> {
  const limit = youtubeDailyUploadLimit();
  const resetAt = nextPacificMidnight(now);
  await exhaustFixedWindow({ key: uploadKey(now), limit, resetAt });
  // The post that was refused waits for the reset (inngest-functions.ts deferRateLimitedResult).
  await noticeUploadsWaiting(limit, resetAt, now);
}

/**
 * R115-Y item 2: YouTube's general quota, 10,000 units a day for the whole app,
 * reset at midnight Pacific (videos.insert has its own bucket, above). Source:
 * https://developers.google.com/youtube/v3/determine_quota_cost
 */
export const YOUTUBE_DAILY_UNITS = 10_000;

/** thumbnails.set, a video's cover: 50 units (same source). */
export const YOUTUBE_COVER_UNITS = 50;

function unitsKey(now: Date): string {
  return `quota:youtube:units:${pacificDayKey(now)}`;
}

/** The numbers job's own units (videos.list and the channel titles), against its share (metricsScanner.ts). */
function numbersUnitsKey(now: Date): string {
  return `quota:youtube:units:numbers:${pacificDayKey(now)}`;
}

/**
 * Count units this app spent with YouTube on the Pacific day of `now`: the
 * numbers job (`"numbers"`, also counted toward its own share) and covers
 * (`"other"`). A connect's channels.list (1 unit) is not counted: its route is
 * left as it is, and the share leaves room for it. When the day's total passes
 * 80% of YOUTUBE_DAILY_UNITS the operator hears once (the call that crosses it).
 * Never throws; a store error leaves the units uncounted.
 */
export async function recordYouTubeUnits(
  units: number,
  use: "numbers" | "other",
  now: Date = new Date(),
): Promise<void> {
  if (!(units > 0)) return;
  if (use === "numbers") await addToPacificDay(numbersUnitsKey(now), units, now);
  const total = await addToPacificDay(unitsKey(now), units, now);
  const line = Math.ceil(YOUTUBE_DAILY_UNITS * NOTICE_SHARE);
  if (total === null || total < line || total - units >= line) return;
  await notifyOperator("youtube-units-high", `YouTube units: ${total.toLocaleString("en-US")} of today's ${YOUTUBE_DAILY_UNITS.toLocaleString("en-US")} used`, [
    `Pacific day ${pacificDayKey(now)}: about ${total.toLocaleString("en-US")} of ${YOUTUBE_DAILY_UNITS.toLocaleString("en-US")} YouTube units used (the numbers job, channel titles and covers at 50 each; connects are not counted). They come back at ${nextPacificMidnight(now).toISOString()} (midnight Pacific).`,
    "When they run out, a video's cover is not set (its owner reads that YouTube's daily allowance was used up) and connecting YouTube fails until midnight Pacific. The numbers job already stops at its own share.",
    "What to do: docs/OPERATING.md, YouTube's daily allowances. If this comes on ordinary days, ask Google for a higher YouTube quota.",
  ]);
}

/** The numbers job's units on the Pacific day of `now`; 0 when none or when the store fails (fail open). */
export async function youtubeNumbersUnitsSpent(now: Date = new Date()): Promise<number> {
  try {
    const entry = await prisma.rateLimitEntry.findUnique({ where: { key: numbersUnitsKey(now) } });
    return entry?.count ?? 0;
  } catch (error) {
    console.error("[youtubeQuota] store error, numbers units not read", error);
    return 0;
  }
}
