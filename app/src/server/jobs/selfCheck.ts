import type { Platform } from "@prisma/client";

import { pinnedVersionLines } from "@/lib/apiSunsets";
import { prisma } from "@/lib/db";
import { pinterestApiEnvProblem } from "@/lib/pinterestApi";
import { countWord } from "@/lib/plural";
import { platformLabel } from "@/lib/platforms";
import { nextAuthUrlProblem } from "@/lib/siteOrigin";
import { SERVICE_DAILY_POST_LIMIT_CODE } from "@/lib/usageLimits";
import { emailAllowanceSelfCheckLine } from "@/server/notifications/emailAllowance";
import { OPERATOR_LINE_MAX, notifyOperator } from "@/server/notifications/operatorNotice";
import { readServiceStorage, storageHighNotice, storageIsHigh, storageUnmeasuredNotice } from "@/server/usage/storageCeiling";

/** Failures that are the workspace's own state, not the platform refusing us (R83). */
const WORKSPACE_OWN_CODES: ReadonlySet<string> = new Set([
  "X_MONTHLY_LIMIT",
  "YOUTUBE_WORKSPACE_DAILY_LIMIT",
  "WORKSPACE_DAILY_POST_LIMIT",
  "OWNER_DAILY_POST_LIMIT",
  "WORKSPACE_PAUSED",
  "PLAN_ENDED",
  "CONNECTION_GONE",
  "RECONNECT_REQUIRED",
]);

/**
 * R82-OP: the operator's daily self-check (the `operator-self-check` cron in
 * inngest-functions.ts). Four grouped queries, one read of each connection's
 * platform and access token (R124-T, opened in memory only) and one read of
 * yesterday's email counts (R92-E), then ONE email, and only when a line below
 * was crossed.
 * Counts, platforms and error codes only: nothing a customer wrote and no
 * address. docs/OPERATING.md says what each line means.
 */

/** The window every line looks back over. */
export const SELF_CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** (a) A scheduled post still `scheduled` this long after its slot: the scanner is not running. */
export const OVERDUE_AFTER_MS = 30 * 60 * 1000;

/** (b) A platform is named when at least this many of its posts failed... */
export const PLATFORM_FAILURES_MIN = 5;
/** ...and at least this share of its attempts failed. */
export const PLATFORM_FAILURE_SHARE = 0.5;

/** (c) Connections of one platform flagged for reconnect in the window. */
export const RECONNECT_FLAGS_MIN = 3;

/**
 * R105-B fix round 2: how long the self-check waits for the service's stored
 * total. A daily job, not an upload a person waits on, so several seconds
 * rather than an upload's 1 s: a slow first query that morning must not cost
 * the storage-high notice.
 */
export const SELF_CHECK_STORAGE_READ_BOUND_MS = 10_000;

/** The shortest UTC time a line names: "2026-12-04 05:00 UTC". */
function utcMinute(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The lines that crossed, in (a)-(i) order; empty when all is well. */
export async function selfCheckLines(now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - SELF_CHECK_WINDOW_MS);
  const [overdue, gaveUp, results, flagged, signIns] = await Promise.all([
    prisma.postJob.aggregate({
      where: {
        status: "scheduled",
        scheduledFor: { lt: new Date(now.getTime() - OVERDUE_AFTER_MS) },
        // Held for approval: never due, whatever its time (as the claim reads it).
        NOT: { submittedForApprovalAt: { not: null }, approvedAt: null },
      },
      _count: { _all: true },
      _min: { scheduledFor: true },
    }),
    prisma.postJob.count({ where: { gaveUpAt: { gte: since } } }),
    prisma.postJobResult.groupBy({
      by: ["platform", "status", "errorCode"],
      where: { updatedAt: { gte: since }, status: { in: ["success", "failed"] } },
      _count: { _all: true },
    }),
    prisma.socialConnection.groupBy({
      by: ["platform"],
      where: { needsReconnect: true, refreshFailedAt: { gte: since } },
      _count: { _all: true },
    }),
    // (i) Opened in memory only (lib/db.ts); null is one the key can't open.
    prisma.socialConnection.findMany({ select: { platform: true, accessToken: true } }),
  ]);

  const lines: string[] = [];

  // (a) Nothing claims due posts: Inngest or the scanner is down.
  const overdueCount = overdue._count._all;
  if (overdueCount > 0) {
    const oldest = overdue._min.scheduledFor;
    lines.push(
      `${overdueCount} scheduled posts are more than 30 minutes past their time and still waiting${oldest ? ` (oldest due ${utcMinute(oldest)})` : ""}. Check that Inngest is running and the scheduled-post-scanner runs every 10 minutes.`,
    );
  }

  // (b) A platform refusing most of what we send: an app revoked, credits used
  // up, a retired endpoint, our storage. The service's own limit is (e), not this.
  // R83: a result refused by the workspace's own limit, pause or plan, or by
  // one account needing a reconnect (line c counts those), never reached the
  // platform's API: it leaves both counts, so the share is of what we sent.
  const workspaceOwn = (code: string | null): boolean =>
    code !== null && (WORKSPACE_OWN_CODES.has(code) || code.endsWith("_RECONNECT_REQUIRED"));
  const byPlatform = new Map<Platform, { attempts: number; failed: number; codes: Map<string, number> }>();
  let refusedByLimit = 0;
  for (const row of results) {
    const count = row._count._all;
    if (row.status === "failed" && row.errorCode === SERVICE_DAILY_POST_LIMIT_CODE) {
      refusedByLimit += count;
      continue;
    }
    if (row.status === "failed" && workspaceOwn(row.errorCode)) continue;
    const entry = byPlatform.get(row.platform) ?? { attempts: 0, failed: 0, codes: new Map<string, number>() };
    entry.attempts += count;
    if (row.status === "failed") {
      entry.failed += count;
      const code = row.errorCode ?? "NO_CODE";
      entry.codes.set(code, (entry.codes.get(code) ?? 0) + count);
    }
    byPlatform.set(row.platform, entry);
  }
  // One line per platform, so no platform is cut off another's line. Codes are
  // named, biggest first, while the line stays within the notice's line cap;
  // the rest are counted, so a list is never cut without saying so.
  for (const [platform, entry] of byPlatform) {
    if (entry.failed < PLATFORM_FAILURES_MIN || entry.failed < entry.attempts * PLATFORM_FAILURE_SHARE) continue;
    const codes = [...entry.codes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const head = `${platformLabel(platform)} failed ${entry.failed} of ${entry.attempts} posts in the last 24 hours`;
    const tail = ". Check that platform's app, credits and API version.";
    const named: string[] = [];
    for (const [index, [code, count]] of codes.entries()) {
      const more = codes.length - index - 1;
      const next = [...named, `${code} ${count}`, ...(more > 0 ? [`and ${more} more codes`] : [])];
      if (`${head} (${next.join(", ")})${tail}`.length > OPERATOR_LINE_MAX) break;
      named.push(`${code} ${count}`);
    }
    const left = codes.length - named.length;
    if (left > 0) named.push(`and ${left} more codes`);
    lines.push(`${head} (${named.join(", ")})${tail}`);
  }

  // (c) Many connections of one platform lost at once: the platform revoked our app or changed its sign-in.
  const lost = flagged
    .filter((row) => row._count._all >= RECONNECT_FLAGS_MIN)
    .map((row) => `${platformLabel(row.platform)}: ${row._count._all}`);
  if (lost.length > 0) {
    lines.push(`Connections that need reconnecting since yesterday: ${lost.join("; ")}. Check the app's status at that platform.`);
  }

  // (d) Posts the scanner gave up on: they were not sent on time.
  if (gaveUp > 0) {
    lines.push(`${gaveUp} scheduled posts were given up in the last 24 hours (not sent on time; their owners were told).`);
  }

  // (e) The service's daily limit refused scheduled posts.
  if (refusedByLimit > 0) {
    lines.push(`${refusedByLimit} platform posts were refused by the service's daily limit in the last 24 hours. See the admin page's usage.`);
  }

  // (f) R92-E: yesterday's (UTC) emails held for the day's allowance or refused by Resend.
  const emailLine = await emailAllowanceSelfCheckLine(now);
  if (emailLine) lines.push(emailLine);

  // (g) R115-C: a setting that is wrong in a way nothing else reports.
  for (const problem of [nextAuthUrlProblem(), pinterestApiEnvProblem()]) {
    if (problem) lines.push(problem);
  }

  // (h) R118-AI: a pinned API version or model ending within 60 days (lib/apiSunsets.ts).
  lines.push(...pinnedVersionLines(now));

  // (i) R124-T: saved sign-ins TOKEN_ENCRYPTION_KEY can't open. They show
  // Reconnect, which customers can't tell from a lost sign-in; only the
  // operator can bring them all back, with the old key.
  const unopened = new Map<Platform, number>();
  for (const row of signIns) {
    // The column is never null: null is lib/db.ts's "can't be opened".
    if ((row.accessToken as string | null) === null) unopened.set(row.platform, (unopened.get(row.platform) ?? 0) + 1);
  }
  if (unopened.size > 0) {
    const total = [...unopened.values()].reduce((sum, count) => sum + count, 0);
    const named = [...unopened.entries()].map(([platform, count]) => `${platformLabel(platform)} ${count}`).join(", ");
    lines.push(
      `TOKEN_ENCRYPTION_KEY can't open ${total} ${countWord(total, "sign-in", "sign-ins")} (${named}): put the old key back, or each of these connections needs a Reconnect ("The token key changed or was lost").`,
    );
  }

  return lines;
}

/**
 * One pass: the lines, and the email when there are any. Never throws on the send.
 * R105-B: and the storage-high notice, its own kind, when the service's file
 * storage is at 70% of its ceiling (a total that can't be read sends nothing).
 */
export async function runSelfCheck(now: Date): Promise<{ lines: number; sent: boolean }> {
  const lines = await selfCheckLines(now);
  const sent =
    lines.length > 0 &&
    (await notifyOperator(
      "self-check",
      `Daily self-check: ${lines.length} ${countWord(lines.length, "thing", "things")} to look at`,
      lines,
    ));
  // After the other lines, so a slow storage read delays nothing else.
  const reading = await readServiceStorage(now, SELF_CHECK_STORAGE_READ_BOUND_MS);
  if (reading?.measured && storageIsHigh(reading.storage)) {
    await notifyOperator("storage-high", ...storageHighNotice(reading.storage));
  } else if (reading && !reading.measured) {
    // R106-L: no measurement under 48 hours old, so uploads are not held back.
    await notifyOperator("storage-unmeasured", ...storageUnmeasuredNotice(reading.lastMeasuredAt));
  }
  return { lines: lines.length, sent };
}
