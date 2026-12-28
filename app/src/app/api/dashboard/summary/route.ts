import { NextResponse, after } from "next/server";
import type { Prisma } from "@prisma/client";

import { withoutPairedStories } from "@/lib/countOnce";
import { prisma } from "@/lib/db";
import { googleLocationMissing } from "@/lib/googleLocation";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { getWorkspaceContext } from "@/lib/workspace";
import { AWAITING_APPROVAL } from "@/lib/approval";
import { planIncludes } from "@/lib/planFeatures";
import type { DashboardSummary } from "@/lib/needsYou";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { notifyOperator, operatorNoticeRecentlySent } from "@/server/notifications/operatorNotice";
import { countRemindersDue } from "@/server/reviewAsks";
import { getWorkspacesNeedingAttention } from "@/server/overview/workspaceOverview";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** A post still scheduled this long after its time was not claimed by the 10-minute scanner. */
const OVERDUE_AFTER_MS = 30 * 60 * 1000;

/**
 * R82-OP: Inngest cannot report that Inngest is dead, but the dashboard can.
 * After the response, unless the operator was told within the hour: one
 * indexed read for this workspace's oldest post still scheduled more than 30
 * minutes after its time (a held post is never due), and the notice when
 * there is one. Never throws: a failure is the notice's own log line.
 */
async function tellOperatorIfOverdue(workspaceId: string, now: Date): Promise<void> {
  try {
    if (operatorNoticeRecentlySent("scanner-overdue")) return;
    const overdue = await prisma.postJob.findFirst({
      where: {
        workspaceId,
        status: "scheduled",
        scheduledFor: { lt: new Date(now.getTime() - OVERDUE_AFTER_MS) },
        NOT: AWAITING_APPROVAL,
      },
      orderBy: { scheduledFor: "asc" },
      select: { scheduledFor: true },
    });
    if (!overdue?.scheduledFor) return;
    await notifyOperator("scanner-overdue", "Scheduled posts are not being sent", [
      `Workspace ${workspaceId} has a post still scheduled for ${overdue.scheduledFor.toISOString()}, more than 30 minutes ago.`,
      "The scheduled-post-scanner (every 10 minutes) is not claiming due posts. Check that Inngest is running and the app is synced.",
    ]);
  } catch {
    // Best-effort: the dashboard has answered already.
  }
}

/** A draft or scheduled post a client asked to change (the review link sets the time). */
const CLIENT_CHANGE_REQUESTED: Prisma.PostJobWhereInput = {
  status: { in: ["draft", "scheduled"] },
  clientChangeRequestedAt: { not: null },
};

/**
 * Posts matching `where`, a Feed and Story pair counted once by the shared rule
 * (lib/countOnce.ts): it is one post to the owner, as the Queue's one card
 * shows it. Only the matching Story jobs and the feed jobs they name are read,
 * a handful at most. R2-client-journey L1 (client changes), R3-client-journey
 * L1 (posts that did not fully go out) and M1 (held posts) all count this way.
 */
async function countPostsOnce(workspaceId: string, where: Prisma.PostJobWhereInput): Promise<number> {
  const pairSelect = { id: true, storyOfPostJobId: true } as const;
  const [matching, stories] = await Promise.all([
    prisma.postJob.count({ where: { workspaceId, ...where } }),
    prisma.postJob.findMany({
      where: { workspaceId, ...where, storyOfPostJobId: { not: null } },
      select: pairSelect,
    }),
  ]);
  const feedIds = [...new Set(stories.map((story) => story.storyOfPostJobId).filter((id): id is string => id !== null))];
  if (feedIds.length === 0) return matching;
  const feeds = await prisma.postJob.findMany({
    where: { workspaceId, ...where, id: { in: feedIds } },
    select: pairSelect,
  });
  const pairRows = [...feeds, ...stories];
  return matching - (pairRows.length - withoutPairedStories(pairRows).length);
}

/**
 * R109-G: for a person in more than one workspace, this one's name and how
 * many of the others need attention, by the all-workspaces page's mark
 * (getWorkspacesNeedingAttention: one membership read, two grouped counts, the
 * week's failed posts and the connections, for all their workspaces together;
 * none of it grows with the month's posts). A person with one workspace pays
 * one indexed count. Never throws:
 * a failure leaves the line out, never this workspace's counts.
 */
async function otherWorkspaces(
  userId: string,
  workspace: { id: string; name: string },
  now: Date,
): Promise<DashboardSummary["otherWorkspaces"]> {
  try {
    const memberships = await prisma.workspaceMember.count({ where: { userId } });
    if (memberships < 2) return null;
    const entries = await getWorkspacesNeedingAttention(userId, now);
    const needingAttention = entries.filter((entry) => entry.workspaceId !== workspace.id && entry.needsAttention).length;
    return { workspaceName: workspace.name, needingAttention };
  } catch (error) {
    logger.error("[dashboard/summary] Other workspaces could not be read; answering without them", { error });
    return null;
  }
}

/** Customers to remind about a review; a failure leaves the row out, never the other counts. */
async function reviewReminders(workspaceId: string, now: Date): Promise<number | undefined> {
  try {
    return await countRemindersDue(workspaceId, now);
  } catch (error) {
    logger.error("[dashboard/summary] Review reminders could not be counted; answering without them", { error });
    return undefined;
  }
}

/**
 * GET /api/dashboard/summary: the counts behind the dashboard's "Needs you"
 * card (N1). Any member may read; counts, the week's failed posts and one
 * findFirst, plus the other-workspaces reads above for a person in several, so
 * the cost does not grow with the month's posts, and nothing but numbers, one
 * time and the open workspace's own name leaves the server.
 */
export async function GET(request: Request) {
  const context = await getWorkspaceContext();
  if (!context) {
    return signedOutResponse();
  }

  // R32 publishing L1: the page's workspace, so a dashboard left on another one never counts this one's posts.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (workspaceRefusal) return workspaceRefusal;

  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "dashboard/summary",
    limit: 60,
    windowMs: 5 * 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  const workspaceId = context.workspace.id;
  const now = new Date();
  const isOwner = context.role === "owner";

  const [problemsLast7Days, awaitingYourApproval, clientChangesRequested, next, google, others, reminders] = await Promise.all([
    countPostsOnce(workspaceId, {
      // updatedAt, not createdAt: a post scheduled weeks ago that failed this
      // week is a problem of this week.
      updatedAt: { gte: new Date(now.getTime() - WEEK_MS) },
      status: { not: "cancelled" },
      OR: [{ status: "failed" }, { results: { some: { status: "failed" } } }],
    }),
    isOwner ? countPostsOnce(workspaceId, AWAITING_APPROVAL) : Promise.resolve(null),
    countPostsOnce(workspaceId, CLIENT_CHANGE_REQUESTED),
    prisma.postJob.findFirst({
      where: {
        workspaceId,
        status: "scheduled",
        scheduledFor: { gt: now },
        NOT: AWAITING_APPROVAL,
      },
      // A Feed and Story pair's rows share the time; the feed row names the
      // post's platforms, so it comes first (Postgres sorts nulls last by default).
      orderBy: [{ scheduledFor: "asc" }, { storyOfPostJobId: { sort: "asc", nulls: "first" } }],
      select: { scheduledFor: true, publishMetadata: true },
    }),
    // F4: a Google listing connected without a location (a client's connect
    // link always does that) fails every Google post until an owner picks one.
    isOwner
      ? prisma.socialConnection.findFirst({
          where: { workspaceId, platform: "google_business_profile" },
          select: { metadata: true },
        })
      : Promise.resolve(null),
    otherWorkspaces(context.user.id, context.workspace, now),
    reviewReminders(workspaceId, now),
  ]);
  const chooseGoogleLocation =
    google && googleLocationMissing({ platform: "google_business_profile", metadata: google.metadata })
      ? context.workspace.name
      : null;

  let nextScheduled: DashboardSummary["nextScheduled"] = null;
  if (next?.scheduledFor) {
    const targets = (next.publishMetadata as { targetPlatforms?: unknown } | null)?.targetPlatforms;
    // No chosen platforms means "every platform connected at publish time".
    const platformCount =
      Array.isArray(targets) && targets.length > 0
        ? targets.length
        : await prisma.socialConnection.count({ where: { workspaceId } });
    nextScheduled = { scheduledFor: next.scheduledFor.toISOString(), platformCount };
  }

  after(() => tellOperatorIfOverdue(workspaceId, now));

  const body: DashboardSummary = {
    problemsLast7Days,
    awaitingYourApproval,
    clientChangesRequested,
    nextScheduled,
    chooseGoogleLocation,
    // R5-new-customer L6: Needs you offers Add many only where the plan includes it.
    addManyIncluded: planIncludes(context.workspace, "bulk"),
    otherWorkspaces: others,
    reviewReminders: reminders,
  };
  return NextResponse.json(body);
}
