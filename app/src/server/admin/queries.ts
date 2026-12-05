import { Prisma, type Platform } from "@prisma/client";

import { billingEnabled, planState, type PlanState } from "@/lib/billing";
import { countPostsOnce, type PairableJob } from "@/lib/countOnce";
import { prisma } from "@/lib/db";
import { toConnectionSummary } from "@/lib/connectionSummary";
import { connectionShownName } from "@/lib/differentAccount";
import { isOperatorUser } from "@/lib/operator";
import { PLATFORM_ORDER } from "@/lib/platforms";
import { resolveWorkspaceLimits, type WorkspaceLimits } from "@/lib/usageLimits";
import { truncateGraphemesWithinCodePoints } from "@/lib/truncate";
import { serviceCapApplies } from "@/server/usage/usageLog";
import { getWorkspaceUsageOrNull, type WorkspaceUsage } from "@/server/usage/workspaceUsage";

import { LIMIT_FIELDS, type LimitField } from "./actions";
import { readPeopleUsageToday, type PersonUsageToday } from "./personUsage";

/**
 * What /admin reads (2026-11-10). Crosses every workspace boundary, so it
 * selects only what the page shows: names, dates, owners' emails and counts.
 * Never a caption, a media file, a link token or anything of a connection but
 * its platform and whether it needs reconnecting. The counts are grouped
 * queries bounded to the workspaces on the page, never one query per row.
 */

export const ADMIN_PAGE_SIZE = 50;
export const ADMIN_SEARCH_MAX_LENGTH = 100;
export const ADMIN_ACTIONS_SHOWN = 50;
export const ADMIN_FAILURES_SHOWN = 20;
export const ADMIN_MEMBERS_SHOWN = 200;
const RECENT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AdminWorkspaceRow = {
  id: string;
  name: string;
  createdAt: Date;
  ownerEmails: string[];
  memberCount: number;
  /** Connected platforms, in the app's platform order. */
  platforms: Platform[];
  /** R85-S item 1: those that need reconnecting, in the app's platform order. */
  reconnectPlatforms: Platform[];
  /** R88-N: posts with a platform that published in 30 days, as the report's "Posts published" counts them. */
  published30d: number;
  /** R88-N: posts that did not fully go out in 30 days, as Needs you counts them (shown as "had a problem"). */
  failed30d: number;
  storageBytes: number;
  pausedAt: Date | null;
  /** 21a: the state the plan columns give, whether or not billing is on. */
  planState: PlanState;
  /** R93-F: a Stripe customer or subscription is stored (billing step 4 in OPERATING.md). Never the ids. */
  stripeLinked: boolean;
};

const OWNERS_SELECT = {
  where: { role: "owner" },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  // R93-F: confirmed or not, so an operator among the owners reads billed by hand.
  select: { user: { select: { email: true, emailVerifiedAt: true } } },
} satisfies Prisma.Workspace$membersArgs;

type Counts = Omit<
  AdminWorkspaceRow,
  "id" | "name" | "createdAt" | "ownerEmails" | "pausedAt" | "planState" | "stripeLinked"
>;

/** 21a: the plan columns, read on both admin pages billing on or off. */
const BILLING_SELECT = {
  billingExempt: true,
  plan: true,
  planStatus: true,
  trialEndsAt: true,
  currentPeriodEnd: true,
  // R10 review: so a missing invoice.paid webhook event shows on the admin page.
  planPaidAt: true,
} satisfies Prisma.WorkspaceSelect;

type BillingColumns = Prisma.WorkspaceGetPayload<{ select: typeof BILLING_SELECT }>;

function byWorkspace(jobs: readonly (PairableJob & { workspaceId: string })[]): Map<string, PairableJob[]> {
  const grouped = new Map<string, PairableJob[]>();
  for (const job of jobs) {
    const list = grouped.get(job.workspaceId) ?? [];
    list.push(job);
    grouped.set(job.workspaceId, list);
  }
  return grouped;
}

/** Members, connections, recent outcomes and storage for these workspaces, one query each. */
async function countsFor(ids: string[], now: Date): Promise<Map<string, Counts>> {
  const counts = new Map<string, Counts>(
    ids.map((id) => [
      id,
      { memberCount: 0, platforms: [], reconnectPlatforms: [], published30d: 0, failed30d: 0, storageBytes: 0 },
    ]),
  );
  if (ids.length === 0) return counts;

  const since = new Date(now.getTime() - RECENT_DAYS * DAY_MS);
  const [members, connections, published, problems, storage] = await Promise.all([
    prisma.workspaceMember.groupBy({
      by: ["workspaceId"],
      where: { workspaceId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.socialConnection.groupBy({
      by: ["workspaceId", "platform", "needsReconnect"],
      where: { workspaceId: { in: ids } },
    }),
    // R88-N: counted as posts, a Feed and Story pair once (countPostsOnce), as
    // the customer's report counts "Posts published" (a result that succeeded)
    // and as Needs you counts "didn't fully go out" (a failed job or result,
    // not cancelled). A partly failed post is in both. The job status alone
    // counted a partly failed post as published only and a pair twice.
    prisma.postJob.findMany({
      // The result's own workspace id too (R88-N fix round 1), so the
      // [workspaceId, updatedAt] index on PostJobResult bounds the read.
      where: {
        workspaceId: { in: ids },
        results: { some: { workspaceId: { in: ids }, status: "success", updatedAt: { gte: since } } },
      },
      select: { id: true, workspaceId: true, storyOfPostJobId: true },
    }),
    prisma.postJob.findMany({
      where: {
        workspaceId: { in: ids },
        updatedAt: { gte: since },
        status: { not: "cancelled" },
        OR: [{ status: "failed" }, { results: { some: { status: "failed" } } }],
      },
      select: { id: true, workspaceId: true, storyOfPostJobId: true },
    }),
    // Summed as bigint, as workspaceUsage.ts does: a total can pass the Int range.
    prisma.$queryRaw<{ workspaceId: string; total: bigint | number | null }[]>`
      SELECT "workspaceId", COALESCE(SUM("sizeBytes"), 0)::bigint AS "total"
      FROM "MediaItem"
      WHERE "workspaceId" IN (${Prisma.join(ids)}) AND "deletedAt" IS NULL
      GROUP BY "workspaceId"`,
  ]);

  for (const row of members) {
    const entry = counts.get(row.workspaceId);
    if (entry) entry.memberCount = row._count._all;
  }
  const platformSets = new Map<string, { all: Set<Platform>; reconnect: Set<Platform> }>();
  for (const row of connections) {
    if (!counts.has(row.workspaceId)) continue;
    const sets = platformSets.get(row.workspaceId) ?? { all: new Set<Platform>(), reconnect: new Set<Platform>() };
    sets.all.add(row.platform);
    if (row.needsReconnect) sets.reconnect.add(row.platform);
    platformSets.set(row.workspaceId, sets);
  }
  for (const [workspaceId, sets] of platformSets) {
    const entry = counts.get(workspaceId);
    if (!entry) continue;
    entry.platforms = PLATFORM_ORDER.filter((platform) => sets.all.has(platform));
    entry.reconnectPlatforms = PLATFORM_ORDER.filter((platform) => sets.reconnect.has(platform));
  }
  for (const [workspaceId, jobs] of byWorkspace(published)) {
    const entry = counts.get(workspaceId);
    if (entry) entry.published30d = countPostsOnce(jobs);
  }
  for (const [workspaceId, jobs] of byWorkspace(problems)) {
    const entry = counts.get(workspaceId);
    if (entry) entry.failed30d = countPostsOnce(jobs);
  }
  for (const row of storage) {
    const entry = counts.get(row.workspaceId);
    if (entry) entry.storageBytes = Number(row.total ?? 0);
  }
  return counts;
}

/**
 * R93-F: `operatorOwned` for planState, from the owners the query already
 * read, only with billing on, as withOperatorOwnership sets it where it is
 * enforced. With billing off the state is what the columns give, as before.
 */
function billedByHandField(owners: { user: { email: string; emailVerifiedAt: Date | null } }[]): { operatorOwned?: true } {
  return billingEnabled() && owners.some((owner) => isOperatorUser(owner.user)) ? { operatorOwned: true } : {};
}

function toRow(
  workspace: {
    id: string;
    name: string;
    createdAt: Date;
    pausedAt: Date | null;
    members: { user: { email: string; emailVerifiedAt: Date | null } }[];
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
  } & BillingColumns,
  counts: Counts | undefined,
  now: Date,
): AdminWorkspaceRow {
  return {
    id: workspace.id,
    name: workspace.name,
    createdAt: workspace.createdAt,
    ownerEmails: workspace.members.map((member) => member.user.email),
    memberCount: counts?.memberCount ?? 0,
    platforms: counts?.platforms ?? [],
    reconnectPlatforms: counts?.reconnectPlatforms ?? [],
    published30d: counts?.published30d ?? 0,
    failed30d: counts?.failed30d ?? 0,
    storageBytes: counts?.storageBytes ?? 0,
    pausedAt: workspace.pausedAt,
    planState: planState({ ...workspace, ...billedByHandField(workspace.members) }, now),
    stripeLinked: Boolean(workspace.stripeCustomerId || workspace.stripeSubscriptionId),
  };
}

/** Name or an owner's email contains the text, ignoring case. Nothing else is searched. */
function searchWhere(search: string): Prisma.WorkspaceWhereInput {
  const text = truncateGraphemesWithinCodePoints(search.trim(), ADMIN_SEARCH_MAX_LENGTH);
  if (!text) return {};
  return {
    OR: [
      { name: { contains: text, mode: "insensitive" } },
      { members: { some: { role: "owner", user: { email: { contains: text, mode: "insensitive" } } } } },
    ],
  };
}

export async function listAdminWorkspaces(args: {
  search: string;
  /** Zero-based. */
  page: number;
  now: Date;
}): Promise<{ rows: AdminWorkspaceRow[]; hasNextPage: boolean }> {
  const page = Number.isSafeInteger(args.page) && args.page > 0 ? args.page : 0;
  const found = await prisma.workspace.findMany({
    where: searchWhere(args.search),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: page * ADMIN_PAGE_SIZE,
    // One more than a page, to know whether there is a next one.
    take: ADMIN_PAGE_SIZE + 1,
    select: {
      id: true,
      name: true,
      createdAt: true,
      pausedAt: true,
      ...BILLING_SELECT,
      stripeCustomerId: true,
      stripeSubscriptionId: true,
      members: OWNERS_SELECT,
    },
  });
  const shown = found.slice(0, ADMIN_PAGE_SIZE);
  const counts = await countsFor(
    shown.map((workspace) => workspace.id),
    args.now,
  );
  return {
    rows: shown.map((workspace) => toRow(workspace, counts.get(workspace.id), args.now)),
    hasNextPage: found.length > ADMIN_PAGE_SIZE,
  };
}

export type AdminActionEntry = {
  id: string;
  createdAt: Date;
  operatorEmail: string;
  action: string;
  detail: Prisma.JsonValue;
};

/** R85-S item 2: why a post failed on one platform. No caption, no customer text. */
export type AdminFailedResult = {
  postJobId: string;
  platform: Platform;
  errorCode: string | null;
  failedAt: Date;
  /** Whether Retry was used on the post (PostJob.retriedAt). */
  retried: boolean;
};

/**
 * R85-S fix round 1: a connection as the Disconnect panel shows it: its id (to
 * pin the delete), the name Settings shows (lib/connectionSummary.ts; null
 * when none is stored) and when it was first connected. Never a token or the
 * raw metadata. Whether it came through a client's connect link is not
 * recorded on the row.
 */
export type AdminConnectionView = { id: string; platform: Platform; name: string | null; connectedAt: Date };

export type AdminMemberView = { email: string; role: "owner" | "member" };

export type AdminWorkspaceDetail = {
  workspace: AdminWorkspaceRow;
  pausedReason: string | null;
  /** 21a: the stored plan fields, the state they give, and whether billing is on (enforced). */
  billing: BillingColumns & { state: PlanState; enabled: boolean; operatorOwned?: true };
  /** The override columns as stored; null means the default applies. */
  overrides: Record<LimitField, number | null>;
  effectiveLimits: WorkspaceLimits;
  /** What the workspace would get with no overrides (its plan with billing on, else environment, else built-in). */
  defaultLimits: WorkspaceLimits;
  /** Null when it could not be read; the page still renders. */
  usage: WorkspaceUsage | null;
  actions: AdminActionEntry[];
  /** The last ADMIN_FAILURES_SHOWN failed results, newest first. */
  failures: AdminFailedResult[];
  /** Each owner's AI calls and upload bytes today; null when the counters could not be read. */
  peopleUsage: PersonUsageToday[] | null;
  /** In the app's platform order. */
  connections: AdminConnectionView[];
  /** Owners first, then by joining; at most ADMIN_MEMBERS_SHOWN. */
  members: AdminMemberView[];
  /**
   * R106-L: the workspace's client upload links, newest first: the id names
   * the Blob folder its files go to (`ul/<id>/`). Never the token.
   */
  uploadLinks: { id: string; createdAt: Date; revokedAt: Date | null }[];
};

export async function getAdminWorkspaceDetail(id: string, now: Date): Promise<AdminWorkspaceDetail | null> {
  const workspace = await prisma.workspace.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      createdAt: true,
      pausedAt: true,
      pausedReason: true,
      limitPostsPerDay: true,
      limitXPostsPerMonth: true,
      limitYoutubeUploadsPerDay: true,
      limitStorageMb: true,
      ...BILLING_SELECT,
      stripeCustomerId: true,
      stripeSubscriptionId: true,
      members: { ...OWNERS_SELECT, select: { user: { select: { id: true, email: true, emailVerifiedAt: true } } } },
    },
  });
  if (!workspace) return null;

  // R85-A's rule, as checkWorkspaceAiQuota and uploadDayAllowance apply it: an
  // unconfirmed owner gets the small day only where the post pools count.
  // Where an operator owns the workspace, checkWorkspaceAiQuota keeps no
  // per-person AI counter, so there is no per-person AI limit to show.
  const operatorOwned = workspace.members.some((member) => isOperatorUser(member.user));
  const poolsCount = serviceCapApplies(workspace, operatorOwned, now);
  const owners = workspace.members.map(({ user }) => ({
    id: user.id,
    email: user.email,
    smallAllowance: poolsCount && !user.emailVerifiedAt,
    aiLimited: !operatorOwned,
  }));

  const [counts, usage, actions, failed, peopleUsage, connectionRows, memberRows, uploadLinks] = await Promise.all([
    countsFor([workspace.id], now),
    getWorkspaceUsageOrNull(workspace.id, now),
    prisma.adminAction.findMany({
      where: { workspaceId: workspace.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: ADMIN_ACTIONS_SHOWN,
      select: { id: true, createdAt: true, operatorEmail: true, action: true, detail: true },
    }),
    // The [workspaceId, updatedAt] index, newest first; updatedAt is when the result finished.
    prisma.postJobResult.findMany({
      where: { workspaceId: workspace.id, status: "failed" },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: ADMIN_FAILURES_SHOWN,
      select: { postJobId: true, platform: true, errorCode: true, updatedAt: true, postJob: { select: { retriedAt: true } } },
    }),
    readPeopleUsageToday(owners, now),
    // metadata is read only to build the shown name here; it never leaves this function.
    prisma.socialConnection.findMany({
      where: { workspaceId: workspace.id },
      select: { id: true, platform: true, accountIdentifier: true, metadata: true, needsReconnect: true, createdAt: true },
    }),
    prisma.workspaceMember.findMany({
      where: { workspaceId: workspace.id },
      orderBy: [{ role: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: ADMIN_MEMBERS_SHOWN,
      select: { role: true, user: { select: { email: true } } },
    }),
    // Only the id and the two dates: never the token's hash or its sealed copy.
    prisma.workspaceUploadLink.findMany({
      where: { workspaceId: workspace.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, createdAt: true, revokedAt: true },
    }),
  ]);

  const overrides = Object.fromEntries(LIMIT_FIELDS.map((field) => [field, workspace[field]])) as Record<
    LimitField,
    number | null
  >;

  const row = toRow(workspace, counts.get(workspace.id), now);
  const billingColumns: BillingColumns = {
    billingExempt: workspace.billingExempt,
    plan: workspace.plan,
    planStatus: workspace.planStatus,
    trialEndsAt: workspace.trialEndsAt,
    currentPeriodEnd: workspace.currentPeriodEnd,
    planPaidAt: workspace.planPaidAt,
  };
  // The limits resolve with the plan only with billing on, exactly as enforced.
  // R93-F: and billed by hand where an operator is among the owners.
  const planFields = { ...billingColumns, ...billedByHandField(workspace.members) };

  return {
    workspace: row,
    pausedReason: workspace.pausedReason,
    billing: { ...planFields, state: row.planState, enabled: billingEnabled() },
    overrides,
    effectiveLimits: resolveWorkspaceLimits({ ...overrides, ...planFields }, process.env, now),
    defaultLimits: resolveWorkspaceLimits(planFields, process.env, now),
    usage,
    actions,
    failures: failed.map((result) => ({
      postJobId: result.postJobId,
      platform: result.platform,
      errorCode: result.errorCode,
      failedAt: result.updatedAt,
      retried: result.postJob.retriedAt !== null,
    })),
    peopleUsage,
    connections: connectionRows
      .map((connection) => ({
        id: connection.id,
        platform: connection.platform,
        name: connectionShownName(toConnectionSummary(connection)),
        connectedAt: connection.createdAt,
      }))
      .sort((a, b) => PLATFORM_ORDER.indexOf(a.platform) - PLATFORM_ORDER.indexOf(b.platform)),
    members: memberRows.map((member) => ({ email: member.user.email, role: member.role })),
    uploadLinks,
  };
}
