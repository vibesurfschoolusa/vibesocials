import { billingFieldsSelect, type BillingFields } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { withOperatorOwnership, workspaceBlock } from "@/lib/workspaceStatus";
import { readLastWeek } from "@/server/mondayEmail/lastWeek";
import { sendEmailOutcome } from "@/server/notifications/email";
import { usableTimeZone } from "@/server/notifications/emailTime";
import { buildMondayEmail } from "@/server/notifications/mondayEmail";

/**
 * The Monday email: what last week brought. The `monday-email` cron calls
 * runMondayEmails once a week, in one step. Each workspace's owners with the
 * switch on get one email; a paused workspace, one whose trial or plan has
 * ended, and one with nothing to tell get none.
 *
 * Nothing is stored and nothing is retried: a step repeated within the day
 * sends the same (workspace, week, owner) idempotency keys, and Resend drops
 * the second copy. The log and the step's output are counts, never an address.
 */

/**
 * A run starts no workspace after this long; the function may run 300 seconds.
 * The last one's Google reads take at most 20 (the reviews; the calls, read at
 * the same time, 10), so by 260 its emails start, with 40 seconds left for them
 * and our own queries.
 */
export const MONDAY_EMAIL_RUN_BUDGET_MS = 240_000;
/** Pause between two sends, as the monthly report's: Resend allows 10 requests a second for all mail together. */
export const MONDAY_EMAIL_SEND_INTERVAL_MS = 600;
/** Workspaces read per query. */
const PAGE_SIZE = 50;

export interface MondayEmailRunResult {
  emailed: number;
  /** Workspaces whose week had nothing to tell. */
  nothingToTell: number;
  /** Workspaces that are paused or ended, or have no owner with the switch on. */
  skipped: number;
  /** Emails the day's allowance held. */
  held: number;
  /** Emails that didn't go for any other reason. */
  failed: number;
  /** Workspaces that couldn't be handled. */
  errors: number;
  /** Workspaces not reached in this run's time. */
  left: number;
}

type WorkspaceRow = {
  id: string;
  name: string;
  createdAt: Date;
  pausedAt: Date | null;
  autoFillTimeZone: string | null;
} & BillingFields;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runMondayEmails(
  opts: { now?: Date; clock?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<MondayEmailRunResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const deadline = clock() + MONDAY_EMAIL_RUN_BUDGET_MS;
  const appBaseUrl = process.env.NEXTAUTH_URL || null;
  const result: MondayEmailRunResult = { emailed: 0, nothingToTell: 0, skipped: 0, held: 0, failed: 0, errors: 0, left: 0 };
  let sentAny = false;

  const handle = async (row: WorkspaceRow): Promise<void> => {
    const workspaceId = row.id;
    // R93-F: billed by hand (an operator among the owners) is never ended.
    if (workspaceBlock(await withOperatorOwnership(workspaceId, row, now), now)) {
      result.skipped++;
      return;
    }
    const owners = await prisma.workspaceMember.findMany({
      where: { workspaceId, role: "owner", user: { notifyMondayEmail: true } },
      orderBy: { userId: "asc" },
      select: { userId: true, user: { select: { email: true, timeZone: true } } },
    });
    if (owners.length === 0) {
      result.skipped++;
      return;
    }

    const zones = [...owners.map((owner) => owner.user.timeZone), row.autoFillTimeZone];
    const timeZone = zones.map(usableTimeZone).find((zone) => zone !== null) ?? "UTC";
    const week = await readLastWeek(workspaceId, now, timeZone);
    const email = buildMondayEmail({ week, workspaceName: row.name, workspaceId, appBaseUrl });
    if (!email) {
      result.nothingToTell++;
      return;
    }

    for (const { userId, user } of owners) {
      if (sentAny) await sleep(MONDAY_EMAIL_SEND_INTERVAL_MS);
      sentAny = true;
      let held = false;
      try {
        const outcome = await sendEmailOutcome(
          { to: user.email, ...email },
          {
            idempotencyKey: `monday-email/${workspaceId}/${week.firstDay}/${userId}`,
            onHeld: () => {
              held = true;
            },
          },
        );
        if (outcome.sent) {
          result.emailed++;
          continue;
        }
        if (held) result.held++;
        else result.failed++;
        logger.warn("[monday-email] One email didn't go; not retried", {
          workspaceId,
          reason: held ? "held" : outcome.reason,
        });
      } catch (error) {
        result.failed++;
        logger.error("[monday-email] Couldn't send one email; carrying on", { workspaceId, error });
      }
    }
  };

  let after: { createdAt: Date; id: string } | null = null;
  const notReached = () =>
    after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : undefined;
  let outOfTime = false;
  while (!outOfTime) {
    const page: WorkspaceRow[] = await prisma.workspace.findMany({
      where: notReached(),
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: PAGE_SIZE,
      select: { id: true, name: true, createdAt: true, pausedAt: true, autoFillTimeZone: true, ...billingFieldsSelect() },
    });
    for (const row of page) {
      if (clock() >= deadline) {
        outOfTime = true;
        break;
      }
      after = { createdAt: row.createdAt, id: row.id };
      try {
        await handle(row);
      } catch (error) {
        result.errors++;
        logger.error("[monday-email] Couldn't handle one workspace; carrying on", { workspaceId: row.id, error });
      }
    }
    if (page.length < PAGE_SIZE) break;
  }

  if (outOfTime) {
    result.left = await prisma.workspace.count({ where: notReached() });
    logger.warn("[monday-email] Workspaces not reached this week", { count: result.left });
  }
  logger.info("[monday-email] Run complete", { ...result });
  return result;
}
