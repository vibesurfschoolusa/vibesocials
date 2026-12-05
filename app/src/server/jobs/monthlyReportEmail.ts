import { RetryAfterError } from "inngest";

import { billingFieldsSelect, type BillingFields } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { defaultReportMonth } from "@/lib/monthlyReport";
import { planIncludes } from "@/lib/planFeatures";
import { withOperatorOwnership, workspaceBlock } from "@/lib/workspaceStatus";
import { isRetryableEmailError, sendEmailOutcome, type SendEmailOutcome } from "@/server/notifications/email";
import { buildMonthlyReportEmail } from "@/server/notifications/monthlyReportEmail";
import { buildMonthlyReport } from "@/server/reports/monthlyReport";

/**
 * The monthly report email (18b). The `monthly-report-email` cron runs on the
 * first three days of each month, one step each, and calls
 * runMonthlyReportEmails once.
 *
 * Workspace.monthlyReportSentFor holds the month (YYYY-MM) a workspace was
 * handled for, whether an email went out or nothing was published. A run takes
 * the workspaces whose marker differs from the month just ended, oldest first,
 * and stops starting new ones after MONTHLY_REPORT_RUN_BUDGET_MS; the next
 * day's run carries on. One the third run does not reach is skipped for that
 * month and logged as a count.
 *
 * The marker is written after a workspace's sends, so a crash between the two
 * sends again on the next attempt; the (workspace, month, owner) idempotency
 * key is what stops the duplicate. The job only reads and emails, so a paused
 * workspace still gets its report.
 *
 * R105-B: the report is a routine email (emailAllowance.ts), held once the
 * day's email is 60% used. A held send is counted as held and the workspace is
 * not marked, so the next run day tries again; each owner whose report went
 * is marked (rememberSent) and never sent it again that month. A send held on
 * the third day is not retried: that month's report stays on the Reports page.
 *
 * P1: a workspace whose plan does not include the email (Starter, with billing
 * on) is marked for the month without building its report, so the next runs
 * pass it by. The plan columns come in the page query, only with billing on.
 */

/** A run stops starting workspaces after this long. */
export const MONTHLY_REPORT_RUN_BUDGET_MS = 150_000;
/**
 * Pause between two sends, the daily digest's (problemDigest.ts): Resend allows
 * 10 requests a second per team, shared with other mail. Kept as its own number,
 * not imported, so neither job's tests depend on the other's module.
 */
export const MONTHLY_REPORT_SEND_INTERVAL_MS = 600;
/** Wait before the one retry of a send that failed retryably, as the daily digest. */
const RETRY_DELAY_MS = 2_000;
/** The cron's last day of the month: what this run does not reach waits for next month's report. */
export const MONTHLY_REPORT_LAST_RUN_DAY = 3;
/** Workspaces read per query. */
const PAGE_SIZE = 50;

export interface MonthlyReportRunResult {
  /** Workspaces given their marker this run. */
  handled: number;
  /** Of those, the ones with nothing published in the month: no email. */
  nothingToReport: number;
  emailed: number;
  /** R105-B: sends that did not go but can later (the day's email allowance held them, a quota, the set-up); the workspace is left for the next run. */
  held: number;
  /** Sends that failed twice, or that Resend refused for good (never retried): counted, and the workspace marked anyway. */
  failed: number;
  /** Workspaces whose report could not be built: left unmarked for the next run. */
  errors: number;
  /** Workspaces not reached in this run's time. */
  left: number;
  /** P1: of those handled, the ones whose plan does not include the email: marked, no report built. */
  notIncluded: number;
}

/** The month a run on `now` reports on: the UTC calendar month before it. */
export function monthJustEnded(now: Date): string {
  return defaultReportMonth(now);
}

/**
 * How long to wait before the one retry, as the daily digest: a rate limit's
 * own delay, never more than RETRY_DELAY_MS so the step keeps its time.
 * The SDK stores the delay as whole seconds or as an ISO date.
 */
function retryDelayMs(error: unknown): number {
  if (!(error instanceof RetryAfterError)) return RETRY_DELAY_MS;
  const raw = error.retryAfter;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  if (!Number.isFinite(ms)) return RETRY_DELAY_MS;
  return Math.min(Math.max(ms, 0), RETRY_DELAY_MS);
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * R105-B: one owner's "this month's report went" mark, a RateLimitEntry row
 * (no schema change). Resend keeps an idempotency key only about 24 hours,
 * and the next run day comes about 24 hours later, so the key alone could let
 * a second copy through. Kept for a week: past the third run day.
 */
const SENT_MARK_MS = 7 * 24 * 60 * 60 * 1000;
const sentMarkKey = (workspaceId: string, month: string, userId: string) =>
  `monthly-report-sent:${workspaceId}:${month}:${userId}`;

/** The owners of `userIds` already marked as sent this month. Throws when the marks can't be read. */
async function ownersAlreadySent(workspaceId: string, month: string, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const byKey = new Map(userIds.map((userId) => [sentMarkKey(workspaceId, month, userId), userId]));
  const rows = await prisma.rateLimitEntry.findMany({ where: { key: { in: [...byKey.keys()] } }, select: { key: true } });
  return new Set(rows.map((row) => byKey.get(row.key)).filter((userId): userId is string => userId !== undefined));
}

/**
 * Mark one owner's report as handled for the month: sent, or refused for good. A failed write is logged, not thrown: the
 * report went. That owner can then get a second copy only if another owner's
 * report was held and the workspace runs again after Resend forgot the key.
 */
async function rememberSent(workspaceId: string, month: string, userId: string, now: Date): Promise<void> {
  const key = sentMarkKey(workspaceId, month, userId);
  const expiresAt = new Date(now.getTime() + SENT_MARK_MS);
  try {
    await prisma.rateLimitEntry.upsert({ where: { key }, create: { key, count: 1, expiresAt }, update: { expiresAt } });
  } catch (error) {
    logger.error("[monthly-report] Couldn't remember that an owner got the report", { workspaceId, userId, error });
  }
}

export async function runMonthlyReportEmails(
  opts: { now?: Date; clock?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<MonthlyReportRunResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const month = monthJustEnded(now);
  const deadline = clock() + MONTHLY_REPORT_RUN_BUDGET_MS;
  const appBaseUrl = process.env.NEXTAUTH_URL || null;

  // A plain `not` would leave out the never-handled workspaces (NULL).
  const pending = { OR: [{ monthlyReportSentFor: null }, { monthlyReportSentFor: { not: month } }] };
  const result: MonthlyReportRunResult = {
    handled: 0,
    nothingToReport: 0,
    emailed: 0,
    held: 0,
    failed: 0,
    errors: 0,
    left: 0,
    notIncluded: 0,
  };
  let sentAny = false;
  let after: { createdAt: Date; id: string } | null = null;
  let outOfTime = false;

  while (!outOfTime) {
    type PageRow = { id: string; createdAt: Date; pausedAt: Date | null } & BillingFields;
    const page: PageRow[] = await prisma.workspace.findMany({
      where: after
        ? {
            ...pending,
            AND: [{ OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }],
          }
        : pending,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: PAGE_SIZE,
      select: { id: true, createdAt: true, pausedAt: true, ...billingFieldsSelect() },
    });

    for (const pageRow of page) {
      if (clock() >= deadline) {
        outOfTime = true;
        break;
      }
      after = { createdAt: pageRow.createdAt, id: pageRow.id };
      const workspaceId = pageRow.id;
      // R93-F: billed by hand (an operator among the owners) is never ended.
      const workspace = await withOperatorOwnership(workspaceId, pageRow, now);

      if (!planIncludes(workspace, "monthlyReportEmail", process.env, now)) {
        await prisma.workspace.updateMany({ where: { id: workspaceId }, data: { monthlyReportSentFor: month } });
        result.notIncluded++;
        result.handled++;
        continue;
      }

      let report;
      try {
        report = await buildMonthlyReport(workspaceId, month, now);
      } catch (error) {
        result.errors++;
        logger.error("[monthly-report] Couldn't build a report; the next run tries again", { workspaceId, error });
        continue;
      }

      if (report.postCount > 0) {
        const [owners, link] = await Promise.all([
          prisma.workspaceMember.findMany({
            where: { workspaceId, role: "owner", user: { notifyMonthlyReport: true } },
            orderBy: { userId: "asc" },
            select: { userId: true, user: { select: { email: true } } },
          }),
          // Whether a client link is on; the token is never read. R18 client-journey
          // L1: only when it opens, by findActiveReviewLink's rule (server/reviewLink.ts):
          // a paused workspace still gets its report, but its client's link answers
          // "not active".
          planIncludes(workspace, "clientLinks", process.env, now) && !workspaceBlock(workspace, now)
            ? prisma.workspaceReviewLink.findFirst({
                where: { workspaceId, revokedAt: null },
                select: { id: true },
              })
            : null,
        ]);
        const email = buildMonthlyReportEmail({ report, workspaceId, appBaseUrl, hasClientLink: link !== null });

        // R105-B: the owners who already got this month's report (an earlier
        // run day, before another owner's was held). Unreadable: nobody is
        // sent anything and the workspace waits for the next run.
        let alreadySent: Set<string>;
        try {
          alreadySent = await ownersAlreadySent(workspaceId, month, owners.map((owner) => owner.userId));
        } catch (error) {
          result.errors++;
          logger.error("[monthly-report] Couldn't read which owners already got the report; the next run tries again", {
            workspaceId,
            error,
          });
          continue;
        }

        let heldHere = 0;
        for (const owner of owners) {
          if (alreadySent.has(owner.userId)) continue;
          if (sentAny) await sleep(MONTHLY_REPORT_SEND_INTERVAL_MS);
          sentAny = true;
          // Fix round 2: the outcome, so a report Resend refused for good is
          // told from one the day's allowance held.
          const send = () =>
            sendEmailOutcome(
              { to: owner.user.email, ...email },
              { idempotencyKey: `monthly-report/${workspaceId}/${month}/${owner.userId}`, throwOnRetryable: true },
            );
          try {
            let outcome: SendEmailOutcome;
            try {
              outcome = await send();
            } catch (error) {
              if (!isRetryableEmailError(error)) throw error;
              await sleep(retryDelayMs(error));
              outcome = await send();
            }
            if (outcome.sent) {
              result.emailed++;
              await rememberSent(workspaceId, month, owner.userId, now);
            } else if (outcome.reason === "refused") {
              // Refused for good (an address or a message Resend will not take):
              // failed, and marked so no later run day tries it again.
              result.failed++;
              logger.error("[monthly-report] Resend refused one report email for good; not retried", {
                workspaceId,
                userId: owner.userId,
              });
              await rememberSent(workspaceId, month, owner.userId, now);
            } else {
              // Held for the day's email allowance, a quota, or the email set-up: the next run day tries again.
              result.held++;
              heldHere++;
            }
          } catch (error) {
            // Not worth holding the other workspaces for: counted and passed.
            result.failed++;
            logger.error("[monthly-report] Couldn't send one report email; carrying on", {
              error,
              workspaceId,
              userId: owner.userId,
            });
          }
        }
        if (heldHere > 0) continue;
      } else {
        result.nothingToReport++;
      }

      await prisma.workspace.updateMany({ where: { id: workspaceId }, data: { monthlyReportSentFor: month } });
      result.handled++;
    }

    if (page.length < PAGE_SIZE) break;
  }

  if (outOfTime) {
    result.left = await prisma.workspace.count({ where: pending });
    if (now.getUTCDate() >= MONTHLY_REPORT_LAST_RUN_DAY) {
      logger.warn("[monthly-report] Workspaces not reached by the last run are skipped for the month", {
        month,
        count: result.left,
      });
    }
  }

  logger.info("[monthly-report] Run complete", { month, ...result });
  return result;
}
