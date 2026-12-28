import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { KEEP_DAYS, askWindowStart, remindWindow, type ReviewAskView } from "@/lib/reviewAsk";

/** The list of people asked for a review (the ReviewAsk table). */

/** The page's list, and the most reminders it and the dashboard's count go to. */
const SHOWN_MAX = 100;

const VIEW_SELECT = { id: true, firstName: true, askedAt: true, remindedAt: true, closedAt: true, locationName: true } as const;
const NEWEST_FIRST: Prisma.ReviewAskOrderByWithRelationInput[] = [{ askedAt: "desc" }, { id: "desc" }];

type ViewRow = {
  id: string;
  firstName: string;
  askedAt: Date;
  remindedAt: Date | null;
  closedAt: Date | null;
  locationName: string | null;
};

/** What leaves the server: named one by one, so who asked never does. */
export function reviewAskView(row: ViewRow): ReviewAskView {
  return {
    id: row.id,
    firstName: row.firstName,
    askedAt: row.askedAt.toISOString(),
    remindedAt: row.remindedAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
    locationName: row.locationName,
  };
}

function keptSince(now: Date): Date {
  return new Date(now.getTime() - KEEP_DAYS * 86_400_000);
}

/** lib/reviewAsk.ts askState's "remind", as a query. */
function remindersDue(workspaceId: string, now: Date) {
  const { after, until } = remindWindow(now.getTime());
  return { workspaceId, askedAt: { gt: after, lte: until }, remindedAt: null, closedAt: null };
}

export async function loadReviewAsks(
  workspaceId: string,
  now: Date,
): Promise<{ asks: ReviewAskView[]; askedLast30Days: number }> {
  const [newest, due, askedLast30Days] = await Promise.all([
    prisma.reviewAsk.findMany({
      where: { workspaceId, askedAt: { gt: keptSince(now) } },
      orderBy: NEWEST_FIRST,
      take: SHOWN_MAX,
      select: VIEW_SELECT,
    }),
    // A busy week can push people still to remind out of the newest 100.
    prisma.reviewAsk.findMany({
      where: remindersDue(workspaceId, now),
      orderBy: NEWEST_FIRST,
      take: SHOWN_MAX,
      select: VIEW_SELECT,
    }),
    prisma.reviewAsk.count({ where: { workspaceId, askedAt: { gt: askWindowStart(now.getTime()) } } }),
  ]);
  const shown = new Set(newest.map((row) => row.id));
  const asks = [...newest, ...due.filter((row) => !shown.has(row.id))];
  return { asks: asks.map(reviewAskView), askedLast30Days };
}

/** For the dashboard's "Needs you": as many as the page's "Remind once" shows. */
export async function countRemindersDue(workspaceId: string, now: Date): Promise<number> {
  return prisma.reviewAsk.count({ where: remindersDue(workspaceId, now), take: SHOWN_MAX });
}

/** The privacy page's 90 days, in the daily clean-up. Never throws, so its other work goes on. */
export async function clearOldReviewAsks(now: Date): Promise<number> {
  try {
    const { count } = await prisma.reviewAsk.deleteMany({ where: { askedAt: { lte: keptSince(now) } } });
    return count;
  } catch (error) {
    logger.warn("[reviewAsks] Deleting old entries failed (tried again tomorrow)", { error });
    return 0;
  }
}
