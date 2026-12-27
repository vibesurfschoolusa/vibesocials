import { randomUUID } from "node:crypto";

import { head } from "@vercel/blob";
import { NextResponse } from "next/server";

import { getWorkspaceContext, getWorkspaceMemberCount } from "@/lib/workspace";
import { accessBlockResponse } from "@/lib/workspaceStatus";
import { noConnectionsMessage } from "@/lib/ownerStepAnswers";
import { BLOB_URL_REJECTED_MESSAGE, canonicalBlobUrl } from "@/lib/blobUrl";
import { parseCoverField, withStoredCoverFacts } from "@/lib/videoCoverField";
import { logoAddressRefusal } from "@/lib/workspaceLogo";
import { coverMediaRefusal } from "@/lib/coverBlobPath";
import { ALT_TEXT_TOO_LONG_MESSAGE, isOverlongAltText } from "@/lib/altText";
import { findOverlongCaption, pickPlatformOverrides } from "@/lib/captionLimits";
import { POST_NOT_CREATED_MESSAGE } from "@/lib/composerSubmitOutcome";
import { captionTooLongResponse, invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { logger } from "@/lib/logger";
import { parsePostMediaFields, withStoredMediaFacts, type PostMediaFields } from "@/lib/mediaInput";
import { MAX_POST_MEDIA, readAltTextField, validatePostMediaList, type PostMediaEntry } from "@/lib/postMedia";
import {
  WORKSPACE_CHANGED_MESSAGE,
  renderedWorkspaceRefusal,
  sentWorkspaceId,
  type ActiveWorkspace,
} from "@/lib/workspaceChanged";
import { textPostsEnabled } from "@/lib/platformLimits";
import { xTextEmptyRefusal } from "@/lib/xTextRefusal";
import {
  assertPostTargetsValid,
  assertTextPostTargetsValid,
  PostTargetingError,
  TEXT_POST_EMPTY_MESSAGE,
  TEXT_POST_STORY_MESSAGE,
} from "@/lib/postTargets";
import { PostJobStatus, Platform, type Prisma } from "@prisma/client";
import {
  AltTextInUseError,
  buildPublishEvent,
  createPostJobForExistingMedia,
  createPostJobOnly,
  immediateStoryCanSend,
  MediaItemUnavailableError,
  resolvePlatformCaptions,

  type PostStoryJobParams,
} from "@/server/jobs/posting";
import { DISPATCH_FAILURE, failPendingPostJobResults } from "@/server/jobs/failPendingResults";
import { notifyOwnersOfApprovalRequest } from "@/server/notifications/approvalRequested";
import { alreadyCreatedBody, findPostByClientKey, isClientKeyConflict, parseClientKey } from "@/server/jobs/postClientKey";
import { FreeRunRefusedError, LimitCheckFailedError, withdrawSend, type WrittenSends } from "@/server/usage/usageLog";
import { checkDailyPostLimit } from "@/server/usage/workspaceUsage";
import { prisma } from "@/lib/db";
import { inngest } from "@/lib/inngest";
import { checkRateLimit } from "@/lib/rateLimit";
import { tooManyTriesResponse } from "@/lib/tooManyTries";
import { isValidPerPlatformOverrides, validateScheduledFor, type PostJobIntent } from "@/lib/scheduling";
import { altTextDetails, deriveApprovalState, shouldHoldForApproval } from "@/lib/approval";
import { REPEAT_STORY_MESSAGE, validateRepeatAt } from "@/lib/repeatSchedule";
import { personLabel, utcDayKey } from "@/lib/usageLimits";
import type {
  FacebookPostMetadata,
  GoogleBusinessPostMetadata,
  InstagramPostMetadata,
  TikTokPostMetadata,
  YouTubePostMetadata,
} from "@/server/platforms/types";
import { googleOptionsToApprove, googlePostDetails, parseGooglePostMetadata } from "@/lib/googlePostOptions";
import {
  hasStoryPart,
  parsePlacementMetadata,
  splitPlacement,
  storyMediaRefusal,
  storyPlatformsOf,
  withStoryCaptions,
  type StoryPlacementField,
  type StoryPlatform,
} from "@/lib/storyPlacement";
import { deferralKindFromErrorCode } from "@/lib/resultDeferral";
import { notSentAtCreation, notSentSentence, sentenceForRecipient } from "@/lib/publishFailureText";
import type { PostJobDTO, PostsResponse } from "@/lib/postsDto";
import {
  isUnconfirmedResult,
  seriesPlaces,
  toPostJobDetailDto,
  toPostJobResultSummaryDto,
  encodePostsCursor,
  decodePostsCursor,
  METRIC_PLATFORMS,
} from "@/lib/postsDto";
import { signedOutResponse } from "@/lib/signedOutResponse";

/** Runtime set of valid PostJobStatus values, for the `?status=` filter. */
const VALID_POST_JOB_STATUSES = new Set<string>(Object.values(PostJobStatus));

const YOUTUBE_PRIVACY_STATUSES = ["public", "unlisted", "private"] as const;

/** How many recent jobs the activity views load. */
const POSTS_PAGE_SIZE = 50;

/**
 * What the list reads per job: display fields, plus what the DTO derives from.
 * Shared by the page query and the Queue's client-change query below.
 */
const POSTS_LIST_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  // 2026-11-01 audit — the version an owner reviews; echoed back as the
  // approval route's `reviewedUpdatedAt` (CHANGED_SINCE_REVIEW guard).
  updatedAt: true,
  scheduledFor: true,
  baseCaption: true,
  // 2026-11-01 audit (M1): with the media item's caption + overrides and
  // `publishMetadata` / `results` below, everything `resolvePlatformCaptions`
  // reads to show the approver what will publish.
  perPlatformOverrides: true,
  // Approval workflow — feeds the derived `approvalState` DTO field.
  submittedForApprovalAt: true,
  approvedAt: true,
  // Client review link — the client's approval or change request.
  clientApprovedAt: true,
  clientChangeRequestedAt: true,
  clientNote: true,
  // Repeat (brief 11): the series it was created in, for "Repeats: 3 of 8".
  seriesId: true,
  // F6: on the Story job of a Feed and Story post, its feed job's id.
  storyOfPostJobId: true,
  // Weekly auto-fill: only whether the run booked it (sent as `autoFilled`), not which run.
  autoFillRunId: true,
  // V1: whether the post has a chosen video cover (sent as `hasCover` only).
  coverTimeMs: true,
  coverImageUrl: true,
  // Null for a post without a file (2026-11-10): no thumbnail, no files.
  mediaItemId: true,
  mediaItem: {
    select: {
      baseCaption: true,
      perPlatformOverrides: true,
      storageLocation: true,
      mimeType: true,
      altText: true,
    },
  },
  // Task 8 — compose-time publish snapshot (Task 7's `publishMetadata`),
  // surfaced read-only via the `publish` DTO field below.
  publishMetadata: true,
  // Team Workspaces (Task 4) — creator attribution for the `createdBy`
  // DTO field. Display fields only: name falls back to the email
  // local-part at map time below, and the full email NEVER reaches the
  // DTO (SEC-1).
  user: { select: { name: true, email: true } },
  results: {
    select: {
      platform: true,
      status: true,
      externalPostId: true,
      externalPostUrl: true,
      errorMessage: true,
      // Platform limits: with the status they say a result is waiting out a
      // rate limit or quota. `errorCode` is read only to tell a daily limit
      // from a rate limit; it never reaches the DTO (SEC-1).
      deferredUntil: true,
      errorCode: true,
      // Video cover (V1): a platform that refused the cover still published.
      note: true,
    },
    orderBy: { platform: "asc" },
  },
} satisfies Prisma.PostJobSelect;

/**
 * Client review link: drafts a client asked to change that the Queue's first
 * page always carries (oldest request first), however old the post is.
 */
const CLIENT_CHANGES_FIRST_MAX = 20;

/** A half of a Feed and Story post that can still take a Queue action. */
const LIVE_HALF_STATUSES: PostJobStatus[] = ["draft", "scheduled"];

/** The list's total order; the cursor is a position in it. */
const POSTS_ORDER = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.PostJobOrderByWithRelationInput[];

/** How many batches one Queue page reads at most while it passes over posts an earlier page carried. */
const MAX_PAGE_BATCHES = 4;

type PostsListRow = Prisma.PostJobGetPayload<{ select: typeof POSTS_LIST_SELECT }>;
type SortKey = { createdAt: Date; id: string };

/** Every row after `key` in POSTS_ORDER. */
function olderThan(key: SortKey): Prisma.PostJobWhereInput[] {
  return [{ createdAt: { lt: key.createdAt } }, { createdAt: key.createdAt, id: { lt: key.id } }];
}

/**
 * Whether `a` sorts at or before `b` in POSTS_ORDER. The id only decides
 * between rows created in the same instant, which in practice are the two
 * halves of one post, so it is compared here only with that same row.
 */
function sortsAtOrBefore(a: SortKey, b: SortKey): boolean {
  const diff = a.createdAt.getTime() - b.createdAt.getTime();
  return diff > 0 || (diff === 0 && a.id >= b.id);
}

/** The ids of Story jobs' feed posts, for a lookup of the other half. */
function feedIdsOf(rows: readonly { storyOfPostJobId: string | null }[]): string[] {
  return Array.from(new Set(rows.map((row) => row.storyOfPostJobId).filter((id): id is string => Boolean(id))));
}

/** Each row's live other half (draft or scheduled, this workspace), by row id. */
async function livePartnerKeys(
  rows: readonly { id: string; storyOfPostJobId: string | null }[],
  workspaceId: string,
): Promise<Map<string, SortKey>> {
  const byRow = new Map<string, SortKey>();
  if (rows.length === 0) return byRow;
  const feedIds = feedIdsOf(rows);
  const partners = await prisma.postJob.findMany({
    where: {
      workspaceId,
      status: { in: LIVE_HALF_STATUSES },
      OR: [{ storyOfPostJobId: { in: rows.map((row) => row.id) } }, ...(feedIds.length ? [{ id: { in: feedIds } }] : [])],
    },
    select: { id: true, storyOfPostJobId: true, createdAt: true },
  });
  for (const partner of partners) {
    if (partner.storyOfPostJobId) byRow.set(partner.storyOfPostJobId, partner);
  }
  for (const row of rows) {
    const feed = row.storyOfPostJobId ? partners.find((partner) => partner.id === row.storyOfPostJobId) : undefined;
    if (feed) byRow.set(row.id, feed);
  }
  return byRow;
}

/**
 * One page in POSTS_ORDER after `cursor`, and the row the next page starts
 * after (null on the last page). One row past the page is read to tell whether
 * a next page exists.
 *
 * R4 lows, item 1 (`pairsTogether`, the Queue): a page carries the live other
 * half of each post on it (readMissingPartners), even one that sorts onto a
 * later page. That page then leaves it out: a row whose live other half sorts
 * at or before the cursor was carried by the page that half is on. The row
 * past the page is judged the same way against the page's last row, so a page
 * whose only follower is a half it carries is the last page. Rows left out
 * are read past in a further batch; they are few (a pair split by a page end).
 */
async function readPostsPage(args: {
  where: Prisma.PostJobWhereInput;
  cursor: SortKey | null;
  workspaceId: string;
  pairsTogether: boolean;
}): Promise<{ pageJobs: PostsListRow[]; cursorJob: SortKey | null }> {
  const { where, cursor, workspaceId, pairsTogether } = args;
  const pageJobs: PostsListRow[] = [];
  let scanFrom = cursor;
  let lastRead: SortKey | null = null;
  for (let batch = 0; batch < MAX_PAGE_BATCHES; batch++) {
    // Keyset predicate for the total order, ANDed with the workspace + status filters.
    const rows = await prisma.postJob.findMany({
      where: scanFrom ? { ...where, OR: olderThan(scanFrom) } : where,
      orderBy: POSTS_ORDER,
      take: POSTS_PAGE_SIZE + 1,
      select: POSTS_LIST_SELECT,
    });
    const partnerOf = pairsTogether ? await livePartnerKeys(rows, workspaceId) : new Map<string, SortKey>();
    for (const row of rows) {
      const full = pageJobs.length === POSTS_PAGE_SIZE;
      const carriedUpTo = full ? pageJobs[pageJobs.length - 1] : cursor;
      const partner = partnerOf.get(row.id);
      lastRead = row;
      if (partner && carriedUpTo && sortsAtOrBefore(partner, carriedUpTo)) continue;
      if (full) return { pageJobs, cursorJob: pageJobs[pageJobs.length - 1] };
      pageJobs.push(row);
    }
    if (rows.length <= POSTS_PAGE_SIZE) return { pageJobs, cursorJob: null };
    scanFrom = rows[rows.length - 1];
  }
  // Every row read is on this page or was carried by one, so the next page
  // starts after the last one read.
  return { pageJobs, cursorJob: lastRead };
}

/**
 * R4 lows, item 1: the live other half of each listed post that is not listed
 * itself (in this workspace), so the Queue shows the pair as one card.
 */
async function readMissingPartners(listed: readonly PostsListRow[], workspaceId: string): Promise<PostsListRow[]> {
  if (listed.length === 0) return [];
  const listedIds = listed.map((job) => job.id);
  const feedIds = feedIdsOf(listed).filter((id) => !listedIds.includes(id));
  return prisma.postJob.findMany({
    where: {
      workspaceId,
      status: { in: LIVE_HALF_STATUSES },
      id: { notIn: listedIds },
      OR: [{ storyOfPostJobId: { in: listedIds } }, ...(feedIds.length ? [{ id: { in: feedIds } }] : [])],
    },
    orderBy: POSTS_ORDER,
    select: POSTS_LIST_SELECT,
  });
}

/**
 * GET /api/posts
 *
 * Additive, read-only list endpoint powering the dashboard "recent activity"
 * and the /activity view. Returns the authenticated user's most recent post
 * jobs with their per-platform results, projected to display-safe fields only
 * (SEC-1 discipline — no tokens, secrets, or raw connection metadata).
 */
export async function GET(request: Request) {
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  // R32 publishing L1: the page's workspace, so a tab left on another one never
  // fills itself with this workspace's posts (Activity's poll, Load more,
  // Settings' "Use my recent posts").
  const refusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (refusal) return refusal;

  // Optional `?status=` filter (Roadmap Phase 5) — a comma-separated list of
  // PostJobStatus values, e.g. `?status=scheduled,draft` for the Queue view.
  // Unknown values are ignored; if nothing valid remains the filter is dropped
  // (returns all), so a bad param can never 500 or silently return empty.
  const url = new URL(request.url);

  const statusParam = url.searchParams.get("status");
  const statusFilter = statusParam
    ? statusParam
        .split(",")
        .map((s) => s.trim())
        .filter((s) => VALID_POST_JOB_STATUSES.has(s))
    : [];

  // Keyset pagination cursor (activity pagination) — an opaque base64url token
  // from a previous page's `nextCursor`. Decode it BEFORE any DB work so a
  // tampered/garbage value is a clean 400 with zero queries; absent or empty
  // means "first page" (no keyset predicate). See encode/decodePostsCursor.
  const cursorParam = url.searchParams.get("cursor");
  let cursor: { createdAt: Date; id: string } | null = null;
  if (cursorParam) {
    cursor = decodePostsCursor(cursorParam);
    if (!cursor) {
      return NextResponse.json({ error: "Invalid cursor." }, { status: 400 });
    }
  }

  // N3: Activity's "Had a problem" tab. Like the cursor, a value we do not
  // know is a 400 rather than silently showing every post.
  const showParam = url.searchParams.get("show");
  if (showParam && showParam !== "problems") {
    return NextResponse.json({ error: "Invalid show filter." }, { status: 400 });
  }

  // Team Workspaces (Task 4) — any member sees every job in the active
  // workspace, not just their own (design doc §4/§7); `createdBy` (below)
  // is what lets the UI attribute each one to its creator.
  const where: Prisma.PostJobWhereInput = { workspaceId: context.workspace.id };
  if (statusFilter.length > 0) {
    where.status = { in: statusFilter as PostJobStatus[] };
  }
  // A post that did not fully go out: the job failed, or one platform did, or
  // it was retried (a retry turns its failed results to pending, then maybe
  // success, and it must not drop off the tab mid-retry). A cancelled post
  // never went out on purpose, so it is not a problem. Under AND so it
  // composes with ?status= and leaves `OR` to the cursor below.
  if (showParam === "problems") {
    where.AND = [
      { status: { not: "cancelled" } },
      {
        OR: [
          { status: "failed" },
          { results: { some: { status: "failed" } } },
          { retriedAt: { not: null } },
        ],
      },
    ];
  }
  // R4 lows, item 1: the Queue (exactly ?status=draft,scheduled) lists both
  // live halves of a Feed and Story post on the same page, so it can always
  // show them as one card. See readPostsPage.
  const queueListing =
    new Set(statusFilter).size === 2 &&
    statusFilter.every((status) => LIVE_HALF_STATUSES.includes(status as PostJobStatus)) &&
    showParam !== "problems";

  try {
    const { pageJobs, cursorJob } = await readPostsPage({
      where,
      cursor,
      workspaceId: context.workspace.id,
      pairsTogether: queueListing,
    });
    const nextCursor = cursorJob ? encodePostsCursor(cursorJob.createdAt, cursorJob.id) : null;

    // Client review link: the Queue (opt-in `?clientChangesFirst=1`, first page
    // only, when drafts are asked for) also gets up to 20 drafts the client
    // asked to change, however old, so none hides behind "Load more". The
    // cursor above still follows the normal page; the Queue de-dupes a later
    // page by id. Every other caller pages exactly as before.
    const wantsClientChanges =
      url.searchParams.get("clientChangesFirst") === "1" &&
      !cursor &&
      (statusFilter.length === 0 || statusFilter.includes("draft"));
    const clientChanges = wantsClientChanges
      ? await prisma.postJob.findMany({
          where: {
            workspaceId: context.workspace.id,
            status: "draft",
            clientChangeRequestedAt: { not: null },
          },
          orderBy: [{ clientChangeRequestedAt: "asc" }, { id: "asc" }],
          take: CLIENT_CHANGES_FIRST_MAX,
          select: POSTS_LIST_SELECT,
        })
      : [];
    const clientChangeIds = new Set(clientChanges.map((job) => job.id));
    const listed = [...clientChanges, ...pageJobs.filter((job) => !clientChangeIds.has(job.id))];
    const jobs = queueListing ? [...listed, ...(await readMissingPartners(listed, context.workspace.id))] : listed;

    // Roadmap Phase 8 (analytics): join the latest engagement snapshot per
    // result. Team Workspaces (Task 4): scoped to the active WORKSPACE, not
    // the caller — the jobs above already span every member (SEC: still
    // never global, just widened from "caller" to "caller's tenant") — and
    // joined by (platform, externalPostId) — the metric's DURABLE identity —
    // so it stays correct across a connection removal (the originating result
    // now survives with a null socialConnectionId; the metric row is keyed by
    // platform + externalPostId either way). YouTube, and since 2026-11-10
    // Instagram, Facebook, LinkedIn and Pinterest (METRIC_PLATFORMS). One
    // extra bounded query; a row matching an id of another platform is
    // dropped by the platform-and-id key below.
    const metricResults = jobs.flatMap((job) =>
      job.results.filter(
        (result) => METRIC_PLATFORMS.includes(result.platform) && Boolean(result.externalPostId),
      ),
    );
    const metricPlatforms = Array.from(new Set(metricResults.map((result) => result.platform)));
    const metricPostIds = Array.from(new Set(metricResults.map((result) => result.externalPostId as string)));

    const metricRows = metricPostIds.length
      ? await prisma.postMetric.findMany({
          where: {
            workspaceId: context.workspace.id,
            platform: { in: metricPlatforms },
            externalPostId: { in: metricPostIds },
          },
          // SEC-1: display fields only — never raw payload, id, userId, or the
          // postJobResultId link.
          select: {
            platform: true,
            externalPostId: true,
            views: true,
            likes: true,
            comments: true,
            shares: true,
            clicks: true,
            saves: true,
            fetchedAt: true,
          },
        })
      : [];

    const metricKey = (platform: string, externalPostId: string) => `${platform}:${externalPostId}`;
    const metricByPost = new Map(metricRows.map((row) => [metricKey(row.platform, row.externalPostId), row]));

    // 07a: a post with several photos has one PostJobMedia row per photo. One
    // grouped query for this page's ids (the (postJobId, position) index serves
    // it), not a `_count` in the page query, which Prisma renders as a join on
    // an aggregate over the whole table.
    const photoCountRows = jobs.length
      ? await prisma.postJobMedia.groupBy({
          by: ["postJobId"],
          where: { postJobId: { in: jobs.map((job) => job.id) } },
          _count: { _all: true },
        })
      : [];
    const photoCountByJobId = new Map(
      photoCountRows.map((row) => [row.postJobId, row._count._all]),
    );

    // Red team follow-up 2026-12-24: the Queue shows an approver each photo and
    // its description. Only a waiting post with several photos needs this query;
    // one photo's comes with the page.
    const waiting = jobs.filter((job) => LIVE_HALF_STATUSES.includes(job.status));
    const waitingWithPhotos = waiting.filter((job) => photoCountByJobId.has(job.id)).map((job) => job.id);
    const photoRows = waitingWithPhotos.length
      ? await prisma.postJobMedia.findMany({
          where: { postJobId: { in: waitingWithPhotos } },
          orderBy: { position: "asc" },
          select: {
            postJobId: true,
            mediaItem: { select: { id: true, storageLocation: true, mimeType: true, altText: true } },
          },
        })
      : [];
    const photosByJobId = new Map(
      waitingWithPhotos.map((id) => [
        id,
        photoRows
          .filter((row) => row.postJobId === id)
          .map(({ mediaItem }) => ({ id: mediaItem.id, url: mediaItem.storageLocation })),
      ]),
    );
    const altTextsByJobId = new Map(
      waiting.map((job) => {
        const photos = photoRows.filter((row) => row.postJobId === job.id).map((row) => row.mediaItem);
        return [job.id, altTextDetails(photos.length > 0 ? photos : job.mediaItem ? [job.mediaItem] : [])];
      }),
    );

    // Repeat (brief 11): every existing post of the page's series, not only the
    // ones on this page, so "3 of 8" counts the whole series. A series has at
    // most 12 posts, so this reads at most 12 rows per post on the page; the
    // seriesId index serves it.
    const seriesIds = Array.from(
      new Set(jobs.map((job) => job.seriesId).filter((id): id is string => Boolean(id))),
    );
    const seriesRows = seriesIds.length
      ? await prisma.postJob.findMany({
          where: { workspaceId: context.workspace.id, seriesId: { in: seriesIds } },
          select: { id: true, seriesId: true, scheduledFor: true, status: true },
        })
      : [];
    const placeByJobId = seriesPlaces(seriesRows);

    // F6: each half of a Feed and Story post says so on its Queue card. Every
    // non-empty page asks, since a feed post's Story may sit on another page:
    // the Story jobs naming any post of the page (storyOfPostJobId index), and
    // the feed posts the page's Story jobs name. A cancelled half is no longer
    // part of the post, and a deleted one is not found, so neither is marked.
    const storyOfIds = Array.from(
      new Set(jobs.map((job) => job.storyOfPostJobId).filter((id): id is string => Boolean(id))),
    );
    const pairRows = jobs.length
      ? await prisma.postJob.findMany({
          where: {
            workspaceId: context.workspace.id,
            status: { not: "cancelled" },
            OR: [
              { storyOfPostJobId: { in: jobs.map((job) => job.id) } },
              ...(storyOfIds.length ? [{ id: { in: storyOfIds } }] : []),
            ],
          },
          select: { id: true, storyOfPostJobId: true, scheduledFor: true, status: true, publishMetadata: true },
        })
      : [];
    const pairById = new Map(pairRows.map((row) => [row.id, row]));
    const hasStory = new Set(pairRows.map((row) => row.storyOfPostJobId).filter(Boolean));
    // Review of R3: each half's live partner (a draft or scheduled post), so a
    // card whose partner is on another page still names it and its time.
    const livePartnerOf = (job: { id: string; storyOfPostJobId: string | null }): PostJobDTO["pairHalf"] => {
      const row = job.storyOfPostJobId
        ? pairById.get(job.storyOfPostJobId)
        : pairRows.find((candidate) => candidate.storyOfPostJobId === job.id);
      if (!row || (row.status !== "draft" && row.status !== "scheduled")) return undefined;
      const kind = job.storyOfPostJobId ? "feed" : "story";
      const targets = (row.publishMetadata as { targetPlatforms?: Platform[] } | null)?.targetPlatforms ?? null;
      return {
        id: row.id,
        kind,
        status: row.status,
        scheduledFor: row.scheduledFor?.toISOString() ?? null,
        platforms: kind === "story" ? storyPlatformsOf(row.publishMetadata) : targets,
      };
    };

    const payload: PostsResponse = {
      // 2026-11-01 scale audit (W3): counted here, on demand — it is no longer
      // a field of the workspace context every route pays for.
      workspaceMemberCount: await getWorkspaceMemberCount(context.workspace.id),
      // Approval workflow — lets the Queue decide between Approve/Reject
      // controls (owner) and a read-only awaiting badge (member).
      workspaceRole: context.role,
      workspaceRequireApproval: context.workspace.requireApproval,
      workspaceId: context.workspace.id,
      nextCursor,
      jobs: jobs.map((job) => {
        // Task 8 — the raw JSON snapshot narrowed to the display fields the
        // DTO exposes. Untyped at the Prisma boundary (Json?), so this cast
        // only asserts the shape we read from — never trusts it beyond that.
        const snapshot = job.publishMetadata as {
          tiktok?: { privacyLevel?: string };
          youtube?: { privacyStatus?: string; madeForKids?: unknown };
          targetPlatforms?: string[];
          googleBusinessProfile?: GoogleBusinessPostMetadata;
        } | null;

        // A waiting post shows what it will publish with, the workspace's default
        // button included; a post that ran shows what was saved on it.
        const google = LIVE_HALF_STATUSES.includes(job.status)
          ? googleOptionsToApprove(snapshot, job.mediaItem?.mimeType, context.workspace)
          : snapshot?.googleBusinessProfile;
        const googleDetails = googlePostDetails(google);
        return {
          id: job.id,
          status: job.status,
          createdAt: job.createdAt.toISOString(),
          updatedAt: job.updatedAt.toISOString(),
          scheduledFor: job.scheduledFor?.toISOString() ?? null,
          // Approval workflow — derived, never a stored enum (lib/approval.ts).
          // 2026-11-10: which platforms this job sent as a Story.
          storyPlatforms: storyPlatformsOf(job.publishMetadata),
          approvalState: deriveApprovalState({
            submittedForApprovalAt: job.submittedForApprovalAt,
            approvedAt: job.approvedAt,
            status: job.status,
          }),
          // Client review link: the client's approval or change request.
          clientApprovedAt: job.clientApprovedAt?.toISOString() ?? null,
          clientChangeRequestedAt: job.clientChangeRequestedAt?.toISOString() ?? null,
          clientNote: job.clientNote ?? null,
          seriesId: job.seriesId ?? null,
          ...(job.autoFillRunId ? { autoFilled: true } : {}),
          hasCover: typeof job.coverTimeMs === "number" || Boolean(job.coverImageUrl),
          ...(job.storyOfPostJobId && pairById.has(job.storyOfPostJobId)
            ? {
                storyOf: {
                  id: job.storyOfPostJobId,
                  scheduledFor: pairById.get(job.storyOfPostJobId)!.scheduledFor?.toISOString() ?? null,
                },
              }
            : {}),
          ...(job.storyOfPostJobId ? { storyHalf: true } : {}),
          ...(hasStory.has(job.id) ? { alsoAsStory: true } : {}),
          ...(livePartnerOf(job) ? { pairHalf: livePartnerOf(job) } : {}),
          ...(placeByJobId.has(job.id)
            ? {
                seriesPosition: placeByJobId.get(job.id)!.position,
                seriesCount: placeByJobId.get(job.id)!.count,
              }
            : {}),
          // Scheduled/draft jobs snapshot their caption on the job itself so
          // editing them never mutates shared reused media; fall back to the
          // media item's caption for immediate/older jobs.
          caption: job.baseCaption ?? job.mediaItem?.baseCaption ?? null,
          // 2026-11-01 audit (M1): the per-platform texts the publish path will
          // use - the owner approves these too, not only `caption`.
          platformCaptions: resolvePlatformCaptions(job, job.mediaItem),
          // Display-only thumbnail source (SEC-1: storageLocation is a public
          // blob URL, already exposed via /api/media — no new secret surface).
          media: job.mediaItem
            ? { url: job.mediaItem.storageLocation, mimeType: job.mediaItem.mimeType }
            : null,
          // 07a: how many files the post has. A single-media post has no rows.
          // A post without a file has none.
          mediaCount: job.mediaItemId === null ? 0 : (photoCountByJobId.get(job.id) ?? 1),
          ...(photosByJobId.has(job.id) ? { photos: photosByJobId.get(job.id) } : {}),
          // Compose-time publish choices, null for legacy/immediate jobs with
          // no snapshot (see PublishMetadataSnapshot, src/server/jobs/posting.ts).
          publish: snapshot || google
            ? {
                targetPlatforms: (snapshot?.targetPlatforms as Platform[] | undefined) ?? null,
                youtubePrivacy: snapshot?.youtube?.privacyStatus ?? null,
                youtubeMadeForKids: snapshot?.youtube ? snapshot.youtube.madeForKids === true : null,
                tiktokPrivacy: snapshot?.tiktok?.privacyLevel ?? null,
                googlePostType: google?.postType ?? null,
                googleButton: google?.button?.type ?? null,
                ...(googleDetails.length > 0 ? { googleDetails } : {}),
              }
            : null,
          ...(altTextsByJobId.get(job.id)?.length ? { altTexts: altTextsByJobId.get(job.id) } : {}),
          // Team Workspaces (Task 4) — creator attribution, by the one person
          // label (R15-new-customer L3): with no name, an owner reads the full
          // address (as on the Team card), a member only the part before the @,
          // so a member's DTO never carries an address (SEC-1). `null` only if
          // the creator relation is missing.
          createdBy: job.user
            ? { name: personLabel(job.user, context.role === "owner") }
            : null,
          results: job.results.map((result) => {
            const metricRow = result.externalPostId
              ? metricByPost.get(metricKey(result.platform, result.externalPostId))
              : undefined;
            return {
              platform: result.platform,
              status: result.status,
              externalPostId: result.externalPostId,
              externalPostUrl: result.externalPostUrl,
              errorMessage: result.errorMessage,
              // Only a pending result is waiting; a failed one that still has an
              // old deferredUntil (its run died) is not.
              deferral:
                result.status === "pending" && result.deferredUntil
                  ? {
                      kind: deferralKindFromErrorCode(result.errorCode),
                      until: result.deferredUntil.toISOString(),
                    }
                  : null,
              // 2026-11-01 scale audit (jobs H6): the commit call's outcome is
              // unknown, so the card warns inline. Only a failed result counts
              // (PUBLISH_UNCONFIRMED, or TikTok's TIKTOK_PUBLISH_PENDING; final
              // review F4); errorCode itself stays server-side (SEC-1).
              unconfirmed: isUnconfirmedResult(result),
              note: result.note ?? null,
              metric: metricRow
                ? {
                    views: metricRow.views,
                    likes: metricRow.likes,
                    comments: metricRow.comments,
                    shares: metricRow.shares,
                    clicks: metricRow.clicks,
                    saves: metricRow.saves,
                    fetchedAt: metricRow.fetchedAt.toISOString(),
                  }
                : null,
            };
          }),
        };
      }),
    };

    return NextResponse.json(payload);
  } catch (error: unknown) {
    logger.error("[GET /api/posts] Unexpected error", {
      error,
      userId: context.user.id,
      workspaceId: context.workspace.id,
    });
    return NextResponse.json(
      { error: "Failed to load posts" },
      { status: 500 },
    );
  }
}

// Shape of the JSON POST body. Fields the handler validates at runtime are
// typed `unknown` (narrowed at use); the rest reflect their consumed types.
// `mediaItemId` (Roadmap Phase 2) is the additive reuse path: a body with
// `mediaItemId` and no `blobUrl` skips upload and re-attaches an existing,
// already-persisted MediaItem instead.
interface CreatePostBody {
  // R105-A: the page's key for this post (Add many: the row's id). A post that
  // already holds it in this workspace is answered "already created".
  clientKey?: unknown;
  // 2026-11-10: `true` makes this a post without a photo. The file fields
  // below must then be absent, and only TEXT_ONLY_PLATFORMS may be targeted.
  textOnly?: unknown;
  blobUrl?: string;
  mediaItemId?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  // Several photos in one post (07a): 1 to MAX_POST_MEDIA files, in order, each
  // `{ blobUrl, filename, mimeType, sizeBytes, altText? }`. Never together with
  // `blobUrl` / `mediaItemId`; one entry is the same as those blob fields.
  media?: unknown;
  // 07d: the photo's description, beside `blobUrl` or `mediaItemId` (and in
  // each `media` entry). Ignored for a video; absent keeps a reused photo's own.
  altText?: unknown;
  // V1: `{ timeMs?, imageUrl?, mimeType?, sizeBytes? }`, a video's cover (lib/videoCoverField.ts).
  cover?: unknown;
  baseCaption?: unknown;
  // `location` is no longer read (R21 publishing-flow L2): no client used it,
  // so a request that still sends one is accepted and the field ignored.
  perPlatformOverrides?: unknown;
  tiktokMetadata?: unknown;
  youtubeMetadata?: { privacyStatus?: unknown; madeForKids?: unknown };
  // 2026-11-10 — the Google post's options (lib/googlePostOptions.ts).
  googleMetadata?: unknown;
  // 2026-11-10 — feed or Story, `{ placement }` (lib/storyPlacement.ts).
  instagramMetadata?: unknown;
  facebookMetadata?: unknown;
  // Task 7 — optional chosen subset of platforms to publish this post to.
  // Absent = every connected platform (legacy/default behavior).
  platforms?: unknown;
  // Roadmap Phase 5. `draft: true` saves a draft (no results, no event);
  // `scheduledFor` (ISO string) schedules for later (no results, no event —
  // the cron claims it when due). Absent both = immediate (today's behavior).
  draft?: unknown;
  scheduledFor?: unknown;
  // 11: 1 to 11 further ISO instants, only with `scheduledFor`; one post is
  // created per instant, all in one transaction (lib/repeatSchedule.ts).
  repeatAt?: unknown;
  // 2026-11-01 audit (M3): the workspace the composer was rendered for. Optional
  // for API compatibility; when present it must equal the active workspace.
  workspaceId?: unknown;
}

/** The body fields that describe a file; a `textOnly` post may carry none of them. */
const FILE_FIELDS = ["blobUrl", "mediaItemId", "media", "filename", "mimeType", "sizeBytes", "altText"] as const;

const TEXT_POST_WITH_FILE_MESSAGE = "A post without a photo can't carry a file. Remove textOnly, or remove the file.";

/** 400 for a rejected platform choice; `code` + `platforms` let a client react without parsing `error`. */
function postTargetingErrorResponse(error: PostTargetingError) {
  return NextResponse.json(
    { error: error.message, code: error.code, platforms: error.platforms },
    { status: 400 },
  );
}

/**
 * R28 client-journey L6: a refused workspace (paused, plan ended, address
 * unconfirmed) is the cookie's, so a tab drawn for another workspace hears
 * about the switch first: the same 409 as below, before the refusal. Only that
 * 409; an absent id or an unreadable body leaves the refusal as it was, and
 * nothing else is read, throttled or written.
 */
function staleTabRefusal(
  request: Request,
  sentBody: Record<string, unknown> | null,
  context: ActiveWorkspace,
): Response | null {
  if (!(request.headers.get("content-type") || "").includes("application/json")) return null;
  if (!sentBody) return null;
  const refusal = createWorkspaceRefusal(sentBody.workspaceId, context);
  return refusal?.status === 409 ? refusal : null;
}

/**
 * Create's workspace refusal: a tab drawn for another workspace hears Create's
 * own sentence ("before posting"); R88-N: a tab drawn for a workspace the
 * person was removed from hears that instead (WORKSPACE_LEFT).
 */
function createWorkspaceRefusal(sent: unknown, context: ActiveWorkspace): Response | null {
  return renderedWorkspaceRefusal(sent, context, { changedMessage: WORKSPACE_CHANGED_MESSAGE });
}

export async function POST(request: Request) {
  // Before the caller is checked: a request held open must not act on an old answer (lib/bodyBeforeCaller.guard.test.ts).
  const parsedBody = await readJsonObject(request);
  const context = await getWorkspaceContext();

  if (!context) {
    return signedOutResponse();
  }

  // Pause (2026-11-10): a paused workspace cannot create or move work.
  const blocked = accessBlockResponse(context);
  if (blocked) return staleTabRefusal(request, parsedBody, context) ?? blocked;

  const contentType = request.headers.get("content-type") || "";

  if (!contentType.includes("application/json")) {
    return NextResponse.json(
      { error: "Content-Type must be application/json" },
      { status: 400 },
    );
  }

  // `null` / an array / a primitive is valid JSON but not a body we can index.
  if (!parsedBody) {
    return invalidJsonBodyResponse();
  }
  const body = parsedBody as CreatePostBody;

  // 2026-11-01 audit (M3): the active workspace is a cookie shared by every
  // tab, so a switch in another tab re-points THIS tab's request — a member's
  // "Submit for approval?" would publish live as the owner of the new
  // workspace. The composer sends the workspace id it was rendered for; refuse
  // on a mismatch. Deliberately the FIRST check after the body is read: nothing
  // below (blob URL canonicalisation, media/job rows, notifications, the
  // publish event) may run for a request meant for another workspace. F6 item
  // 5: the id is required, as for every other owner/member write (an absent or
  // empty one is a 400, not the cookie's workspace); Create and Add many send it.
  // The 409 keeps Create's own sentence ("before posting").
  const workspaceRefusal = createWorkspaceRefusal(body.workspaceId, context);
  if (workspaceRefusal) return workspaceRefusal;

  // R105-A: never the same post twice. A request whose key a post of this
  // workspace already holds (another tab, a duplicated tab, a send whose answer
  // was lost) creates nothing: checked before any storage read, daily limit or
  // write, so it uses no allowance. Two requests in a race are settled by the
  // unique index (the catch below).
  const clientKeyRead = parseClientKey(body.clientKey);
  if (!clientKeyRead.ok) return NextResponse.json({ error: clientKeyRead.error }, { status: 400 });
  const clientKey = clientKeyRead.key;
  if (clientKey) {
    const existing = await findPostByClientKey(context.workspace.id, clientKey);
    if (existing) return NextResponse.json(alreadyCreatedBody(existing));
  }
  const clientKeyArgs = clientKey ? { clientKey } : {};

  // Roadmap Phase 2 (spec §1.2): POST /api/posts triggers live
  // multi-platform publishing — the heaviest external action in the app —
  // and was unlimited until now. Shared by both the blobUrl and mediaItemId
  // (reuse) creation paths below. R105-A fix round 4: checked after the
  // workspace check and the key lookup (one indexed read), so a repeat answered
  // "already created" uses no try; still before any storage read or write.
  // Team Workspaces (Task 4): keyed by user id, not workspace — a per-member
  // throttle, same as every other rate-limited route.
  const rateLimit = await checkRateLimit({
    userId: context.user.id,
    route: "posts/publish",
    limit: 30,
    windowMs: 5 * 60 * 1000,
  });

  if (!rateLimit.allowed) {
    return tooManyTriesResponse(rateLimit);
  }

  // Posts without a photo (2026-11-10). Only `true` turns it on, so every other
  // body takes the file paths below exactly as before.
  const textOnly = body.textOnly === true;
  // Released switched off first (platformLimits.ts textPostsEnabled).
  if (textOnly && !textPostsEnabled()) {
    return NextResponse.json({ error: "Posts without a photo are not available yet." }, { status: 400 });
  }
  if (textOnly && FILE_FIELDS.some((field) => body[field] != null)) {
    return NextResponse.json({ error: TEXT_POST_WITH_FILE_MESSAGE }, { status: 400 });
  }

  const hasMediaList = body?.media != null;
  if (hasMediaList && (body.blobUrl != null || body.mediaItemId != null)) {
    return NextResponse.json(
      { error: "Send either media or blobUrl / mediaItemId, not both." },
      { status: 400 },
    );
  }

  // R69 publishing-flow L1: a description over the cap is refused here, before
  // any cleaning, storage read or media lookup, so a crafted one costs no CPU.
  if (isOverlongAltText(body.altText)) {
    return NextResponse.json({ error: ALT_TEXT_TOO_LONG_MESSAGE }, { status: 400 });
  }
  if (Array.isArray(body.media)) {
    const longAt = body.media.findIndex((entry: unknown) => isOverlongAltText((entry as { altText?: unknown } | null)?.altText));
    if (longAt !== -1) {
      const error = body.media.length > 1 ? `File ${longAt + 1}: ${ALT_TEXT_TOO_LONG_MESSAGE}` : ALT_TEXT_TOO_LONG_MESSAGE;
      return NextResponse.json({ error }, { status: 400 });
    }
  }

  const hasBlobUrl = typeof body?.blobUrl === "string" && body.blobUrl.trim().length > 0;
  const hasMediaItemId =
    typeof body?.mediaItemId === "string" && body.mediaItemId.trim().length > 0;
  // blobUrl wins if a caller somehow sends both, preserving the original
  // (pre-Phase-2) path byte-for-byte for every existing caller.
  const usingExistingMedia = hasMediaItemId && !hasBlobUrl && !hasMediaList;

  if (!hasBlobUrl && !usingExistingMedia && !hasMediaList && !textOnly) {
    return NextResponse.json(
      { error: "blobUrl or mediaItemId is required" },
      { status: 400 },
    );
  }

  // Red team 2026-12-24: every file below is looked up in the store (head(),
  // one billed operation each), so a post with no caption is refused first.
  // The same two checks run again below, unchanged, where they always were.
  if (typeof body?.baseCaption !== "string" || !body.baseCaption.trim()) {
    return NextResponse.json(
      { error: textOnly ? TEXT_POST_EMPTY_MESSAGE : "baseCaption is required" },
      { status: 400 },
    );
  }

  // The blobUrl path creates a MediaItem from the client-supplied metadata, so
  // it is validated (reuse of an existing item ignores these fields).
  let mediaFields: PostMediaFields | undefined;
  // 2026-11-01 audit (M2): the canonical spelling is what gets stored (this path
  // used to store `body.blobUrl` untrimmed), so the shared-blob guard
  // (deleteBlobUnlessShared) can't be bypassed by a variant URL.
  let storedBlobUrl: string | undefined;
  // Several photos (07a): the photos after the first, in order. Stays undefined
  // for one file, so a one-entry list takes the blobUrl path unchanged.
  let extraMedia: PostMediaEntry[] | undefined;
  // 07d: the first (or only) file's cleaned description; undefined for none or a
  // video. The files after it carry their own in `extraMedia`. The create
  // helper writes them with the media rows, in the post's transaction.
  let firstAltText: string | undefined;
  // F5: a new file's size counts against the workspace's storage limit, so its
  // size and type are read from storage (head) and put in place of the ones the
  // request named, before the checks below run on them.
  let fileBody: Record<string, unknown> = body as Record<string, unknown>;
  const storedFacts = (raw: unknown) =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? withStoredMediaFacts(
          raw as Record<string, unknown>,
          typeof (raw as { blobUrl?: unknown }).blobUrl === "string"
            ? canonicalBlobUrl((raw as { blobUrl: string }).blobUrl)
            : null,
          head,
        )
      : Promise.resolve({ ok: true as const, value: raw as Record<string, unknown> });
  if (hasMediaList && Array.isArray(body.media) && body.media.length <= MAX_POST_MEDIA) {
    const checked = await Promise.all(body.media.map(storedFacts));
    const refusedAt = checked.findIndex((result) => !result.ok);
    const refused = checked[refusedAt];
    if (refused && !refused.ok) {
      const error = checked.length > 1 ? `File ${refusedAt + 1}: ${refused.error}` : refused.error;
      return NextResponse.json({ error }, { status: 400 });
    }
    fileBody = { ...body, media: checked.map((result) => (result.ok ? result.value : null)) };
  } else if (hasBlobUrl) {
    const checked = await storedFacts(body);
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    fileBody = checked.value;
  }

  if (hasMediaList) {
    const listValidation = validatePostMediaList(fileBody.media);
    if (!listValidation.ok) {
      return NextResponse.json({ error: listValidation.error }, { status: 400 });
    }
    const [first, ...rest] = listValidation.value;
    storedBlobUrl = first.storageLocation;
    mediaFields = { filename: first.originalFilename, mimeType: first.mimeType, sizeBytes: first.sizeBytes };
    firstAltText = first.altText;
    // An entry carries `altText` only when it has one (validatePostMediaList).
    if (rest.length > 0) extraMedia = rest;
  } else if (hasBlobUrl) {
    const canonical = canonicalBlobUrl(body.blobUrl as string);
    if (!canonical) {
      return NextResponse.json({ error: BLOB_URL_REJECTED_MESSAGE }, { status: 400 });
    }
    // A workspace's logo has no media row to protect it (lib/workspaceLogo.ts).
    const logoRefusal = logoAddressRefusal(body.blobUrl as string);
    if (logoRefusal) {
      return NextResponse.json({ error: logoRefusal }, { status: 400 });
    }
    // Nor has a video cover (lib/coverBlobPath.ts coverMediaRefusal).
    const coverRefusal = coverMediaRefusal(body.blobUrl as string);
    if (coverRefusal) {
      return NextResponse.json({ error: coverRefusal }, { status: 400 });
    }
    storedBlobUrl = canonical;
    const mediaValidation = parsePostMediaFields(fileBody);
    if (!mediaValidation.ok) {
      return NextResponse.json({ error: mediaValidation.error }, { status: 400 });
    }
    mediaFields = mediaValidation.value;
  }
  if (!hasMediaList && !textOnly) {
    // The reuse path has no mimeType here: the write is limited to photos.
    const altText = readAltTextField(body.altText, mediaFields?.mimeType ?? "image/");
    if (!altText.ok) {
      return NextResponse.json({ error: altText.error }, { status: 400 });
    }
    firstAltText = altText.value;
  }

  // V1: the video's cover. A post without a file has no video to cover; the
  // reuse path does not know the file's type here (the clients only apply a
  // cover to a video). R3-security M1: the cover image's type and size are
  // read from storage, as the post's own file's are.
  const storedCover = textOnly ? null : await withStoredCoverFacts(body.cover, context.workspace.id, head);
  if (storedCover && !storedCover.ok) {
    return NextResponse.json({ error: storedCover.error }, { status: 400 });
  }
  const coverField = textOnly && body.cover != null
    ? ({ ok: false, error: "A cover can only be chosen for a video." } as const)
    : parseCoverField(
        storedCover ? storedCover.value : body.cover,
        usingExistingMedia ? null : (mediaFields?.mimeType ?? null),
        context.workspace.id,
      );
  if (!coverField.ok) {
    return NextResponse.json({ error: coverField.error }, { status: 400 });
  }
  const coverArgs = coverField.value ? { cover: coverField.value } : {};

  const baseCaptionRaw = body?.baseCaption;
  const overridesRaw = body?.perPlatformOverrides;
  const tiktokMetadataRaw = body?.tiktokMetadata;
  const youtubeMetadataRaw = body?.youtubeMetadata;

  // The text is the whole of a post without a photo, so its refusal says so.
  if (textOnly && (typeof baseCaptionRaw !== "string" || !baseCaptionRaw.trim())) {
    return NextResponse.json({ error: TEXT_POST_EMPTY_MESSAGE }, { status: 400 });
  }
  if (typeof baseCaptionRaw !== "string" || !baseCaptionRaw.trim()) {
    return NextResponse.json(
      { error: "baseCaption is required" },
      { status: 400 },
    );
  }
  // 2026-11-01 scale audit (jobs, event size): the caption rides in the publish event
  // and in every step output, so its length is capped before any write.
  const overlongBase = findOverlongCaption({ baseCaption: baseCaptionRaw });
  if (overlongBase) return captionTooLongResponse(overlongBase);

  let perPlatformOverrides: Partial<Record<Platform, string>> | undefined;
  if (overridesRaw != null) {
    // Require a Record<string,string> (review Minor #3 — reject arrays and
    // non-string values so a later publish can't feed a non-string to caption
    // building).
    if (!isValidPerPlatformOverrides(overridesRaw)) {
      return NextResponse.json(
        { error: "perPlatformOverrides must be an object of string values if provided" },
        { status: 400 },
      );
    }
    // 2026-11-01 scale audit (jobs, event size): only platform keys are ever published
    // (`overrides?.[platform]`), so any other key is dropped here - what bounds
    // the event at 1 base + 8 overrides x 10,000 characters - and the cap is
    // checked on what is left.
    perPlatformOverrides = pickPlatformOverrides(overridesRaw);
    const overlongOverride = findOverlongCaption({ perPlatformOverrides });
    if (overlongOverride) return captionTooLongResponse(overlongOverride);
  }

  let youtubeMetadata: YouTubePostMetadata | undefined;
  if (youtubeMetadataRaw != null) {
    if (
      typeof youtubeMetadataRaw !== "object" ||
      !YOUTUBE_PRIVACY_STATUSES.includes(
        youtubeMetadataRaw.privacyStatus as YouTubePostMetadata["privacyStatus"],
      )
    ) {
      return NextResponse.json(
        {
          error:
            "youtubeMetadata.privacyStatus must be one of: public, unlisted, private",
        },
        { status: 400 },
      );
    }
    // R85: optional; absent means not made for kids at publish time.
    const madeForKids = youtubeMetadataRaw.madeForKids;
    if (madeForKids !== undefined && typeof madeForKids !== "boolean") {
      return NextResponse.json({ error: "youtubeMetadata.madeForKids must be true or false" }, { status: 400 });
    }
    youtubeMetadata = {
      privacyStatus: youtubeMetadataRaw.privacyStatus as YouTubePostMetadata["privacyStatus"],
      ...(madeForKids !== undefined ? { madeForKids } : {}),
    };
  }

  // 2026-11-10: the Google post's button / event / offer. Absent (or null) means
  // none chosen, so the workspace's default button applies at publish time.
  let googleMetadata: GoogleBusinessPostMetadata | undefined;
  if (body?.googleMetadata != null) {
    const parsed = parseGooglePostMetadata(body.googleMetadata);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    googleMetadata = parsed.value;
  }

  // Validate TikTok metadata into a clean typed object (previously forwarded raw
  // — now at parity with youtube, and normalized so it can be persisted on
  // scheduled/draft jobs, review B1). `privacyLevel` must be a STRING if present
  // and is normalized to "" when absent; whether "" is acceptable is decided by
  // the platform-targeting check further down (2026-11-01 audit, ruling R5:
  // TikTok as a target needs an explicit level for EVERY intent, so nothing
  // silently publishes as SELF_ONLY). TikTok's allowed set is per-creator
  // (resolved from creator-info), so it's not a fixed enum here; the toggles
  // coerce to booleans.
  let tiktokMetadata: TikTokPostMetadata | undefined;
  if (tiktokMetadataRaw != null) {
    if (typeof tiktokMetadataRaw !== "object" || Array.isArray(tiktokMetadataRaw)) {
      return NextResponse.json(
        { error: "tiktokMetadata must be an object if provided" },
        { status: 400 },
      );
    }
    const raw = tiktokMetadataRaw as Record<string, unknown>;
    if (raw.privacyLevel !== undefined && typeof raw.privacyLevel !== "string") {
      return NextResponse.json(
        { error: "tiktokMetadata.privacyLevel must be a string" },
        { status: 400 },
      );
    }
    // TikTok guideline 2c: interactions stay off unless the user turned them on,
    // so a missing flag means "disabled", never "allowed".
    const disabledUnlessFalse = (value: unknown) => (value === undefined ? true : Boolean(value));
    tiktokMetadata = {
      privacyLevel: typeof raw.privacyLevel === "string" ? raw.privacyLevel : "",
      disableComment: disabledUnlessFalse(raw.disableComment),
      disableDuet: disabledUnlessFalse(raw.disableDuet),
      disableStitch: disabledUnlessFalse(raw.disableStitch),
      ...(raw.brandedContent !== undefined ? { brandedContent: Boolean(raw.brandedContent) } : {}),
      ...(raw.brandOrganic !== undefined ? { brandOrganic: Boolean(raw.brandOrganic) } : {}),
    };
  }

  // Task 7 — optional per-post platform targeting: a chosen subset of the
  // user's connected platforms to publish to. Absent (`undefined`) means
  // "every connection" (legacy/default behavior) all the way down through
  // the create helpers. SEC-1: only ever a display-safe Platform enum value.
  const VALID_PLATFORMS = new Set<string>(Object.values(Platform));
  let targetPlatforms: Platform[] | undefined;
  if (body?.platforms != null) {
    if (!Array.isArray(body.platforms) || body.platforms.some((p) => typeof p !== "string")) {
      return NextResponse.json(
        { error: "platforms must be an array of platform names" },
        { status: 400 },
      );
    }
    const unknown = body.platforms.filter((p) => !VALID_PLATFORMS.has(p));
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: `Unknown platform(s): ${unknown.join(", ")}` },
        { status: 400 },
      );
    }
    const deduped = Array.from(new Set(body.platforms)) as Platform[];
    if (deduped.length === 0) {
      return NextResponse.json({ error: "Select at least one platform." }, { status: 400 });
    }
    targetPlatforms = deduped;
  }

  // 2026-11-10: feed or Story. Read only for a platform the post targets (with
  // no list, every connection is a target). Only a Story is kept: feed is the
  // same as no field, so a feed post creates exactly the job and event it did.
  // Q1: "both" (Feed and Story) passes every Story rule, then is a feed choice
  // for the main job plus this platform in a second, Story job.
  const readPlacement = (
    platform: StoryPlatform,
    field: StoryPlacementField,
  ):
    | { ok: true; value: { placement: "story" } | undefined; storyJob: boolean }
    | { ok: false; response: Response } => {
    if (targetPlatforms && !targetPlatforms.includes(platform)) return { ok: true, value: undefined, storyJob: false };
    const parsed = parsePlacementMetadata(body[field], field);
    if (!parsed.ok) {
      return { ok: false, response: NextResponse.json({ error: parsed.error }, { status: 400 }) };
    }
    if (!parsed.value || !hasStoryPart(parsed.value.placement)) return { ok: true, value: undefined, storyJob: false };
    if (textOnly) {
      return { ok: false, response: NextResponse.json({ error: TEXT_POST_STORY_MESSAGE }, { status: 400 }) };
    }
    const refusal = storyMediaRefusal(platform, 1 + (extraMedia?.length ?? 0));
    if (refusal) return { ok: false, response: NextResponse.json({ error: refusal }, { status: 400 }) };
    const split = splitPlacement(parsed.value);
    return { ok: true, value: split.main, storyJob: split.storyJob };
  };
  const instagramPlacement = readPlacement("instagram", "instagramMetadata");
  if (!instagramPlacement.ok) return instagramPlacement.response;
  const facebookPlacement = readPlacement("facebook_page", "facebookMetadata");
  if (!facebookPlacement.ok) return facebookPlacement.response;
  const instagramMetadata: InstagramPostMetadata | undefined = instagramPlacement.value;
  const facebookMetadata: FacebookPostMetadata | undefined = facebookPlacement.value;
  const placementArgs = {
    ...(instagramMetadata ? { instagramMetadata } : {}),
    ...(facebookMetadata ? { facebookMetadata } : {}),
  };
  // Q1: the Story job of a Feed and Story post, or undefined for none. Its
  // stored metadata is a plain Story, so everything that reads jobs is unchanged.
  const storyJob: PostStoryJobParams | undefined =
    instagramPlacement.storyJob || facebookPlacement.storyJob
      ? {
          targetPlatforms: [
            ...(instagramPlacement.storyJob ? (["instagram"] as const) : []),
            ...(facebookPlacement.storyJob ? (["facebook_page"] as const) : []),
          ],
          ...(instagramPlacement.storyJob ? { instagramMetadata: { placement: "story" as const } } : {}),
          ...(facebookPlacement.storyJob ? { facebookMetadata: { placement: "story" as const } } : {}),
        }
      : undefined;

  // 2026-11-01 audit (Task 9): an EXPLICIT platform list is checked before any
  // row is written — every requested platform must be able to publish this
  // media (named in the 400 otherwise) and, ruling R5, a TikTok target needs an
  // explicit privacy level whatever the intent. The reuse path has no mimeType
  // here (the stored item is the source of truth), so its media check runs in
  // the create helper and surfaces below as the same PostTargetingError; the
  // TikTok rule needs no media and is applied here for both paths.
  try {
    if (textOnly) assertTextPostTargetsValid(targetPlatforms);
    else
      assertPostTargetsValid(
        targetPlatforms,
        // R21 platform-clients M1: every file's type, so each platform is judged
        // on all the files it receives (platformFilesReason), not the first alone.
        mediaFields ? [mediaFields.mimeType, ...(extraMedia ?? []).map((entry) => entry.mimeType)] : null,
        tiktokMetadata,
      );
  } catch (error: unknown) {
    if (error instanceof PostTargetingError) return postTargetingErrorResponse(error);
    throw error;
  }
  // A post with a file still sends the file to X, so only a text post is refused.
  if (textOnly) {
    const xRefusal = await xTextEmptyRefusal({
      baseCaption: baseCaptionRaw,
      xOverride: perPlatformOverrides?.x,
      workspace: context.workspace,
      targetPlatforms,
    });
    if (xRefusal) return NextResponse.json({ error: xRefusal }, { status: 400 });
  }

  // Roadmap Phase 5 — resolve the intent. `draft: true` wins; otherwise a
  // present `scheduledFor` means "schedule" (validated to be a real, future
  // time); otherwise it's an immediate post (today's path, byte-for-byte).
  let intent: PostJobIntent = "immediate";
  let scheduledForDate: Date | null = null;
  if (body?.draft === true) {
    intent = "draft";
  } else if (body?.scheduledFor != null) {
    const validation = validateScheduledFor(body.scheduledFor, new Date());
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    intent = "scheduled";
    scheduledForDate = validation.date;
  }

  // Repeat (brief 11): every time of the series, the first included. Null for
  // a post on its own, which goes down exactly the path it always did.
  let seriesTimes: Date[] | null = null;
  if (body?.repeatAt != null) {
    if (intent !== "scheduled" || !scheduledForDate) {
      return NextResponse.json(
        { error: "A repeating post needs a date and time (scheduledFor). Schedule it, then choose Repeat." },
        { status: 400 },
      );
    }
    if (instagramMetadata || facebookMetadata || storyJob) {
      return NextResponse.json({ error: REPEAT_STORY_MESSAGE }, { status: 400 });
    }
    const repeats = validateRepeatAt(body.repeatAt, scheduledForDate, new Date());
    if (!repeats.ok) {
      return NextResponse.json({ error: repeats.error }, { status: 400 });
    }
    seriesTimes = [scheduledForDate, ...repeats.dates];
  }

  // Approval workflow (2026-07-26): a MEMBER's post that would publish or
  // schedule is held as a `draft` for an owner to approve. The chosen
  // `scheduledFor` is PRESERVED on the row (re-applied below — the create
  // helpers null it for the draft intent) so approving can honor the member's
  // time (lib/approval.ts approvalOutcome).
  const heldForApproval = shouldHoldForApproval({
    role: context.role,
    requireApproval: context.workspace.requireApproval,
    intent,
  });
  const effectiveIntent: PostJobIntent = heldForApproval ? "draft" : intent;

  // Usage limits (2026-11-10): a post committed to a day counts toward that UTC
  // day's limit. A draft (including one held for approval) is not committed yet.
  if (effectiveIntent !== "draft" && !seriesTimes) {
    // Q1: the Story job is a second post on the same day, so Feed and Story is
    // refused wherever two separate posts would be. R8-publishing L2: going out
    // now, it is a second run only when it has a platform it can send to.
    const storyRun =
      storyJob && effectiveIntent === "immediate"
        ? { runsAlsoOnDay: (await immediateStoryCanSend({ workspaceId: context.workspace.id, story: storyJob, targetPlatforms })) ? 1 : 0 }
        : {};
    const refusal = await checkDailyPostLimit({
      workspaceId: context.workspace.id,
      day: scheduledForDate ?? new Date(),
      mode: effectiveIntent === "scheduled" ? "schedule" : "now",
      ...(storyJob ? { alsoOnDay: 1, ...storyRun } : {}),
      viewerUserId: context.user.id,
    });
    if (refusal) {
      return NextResponse.json({ error: refusal.error, code: refusal.code }, { status: 429 });
    }
  }
  // A series: each post counts toward its own UTC day, as if scheduled by hand,
  // and one full day refuses the whole series. The X and YouTube limits count
  // what has published, so each post meets them when it publishes, like any
  // scheduled post.
  if (effectiveIntent !== "draft" && seriesTimes) {
    for (const [index, time] of seriesTimes.entries()) {
      // The stored posts do not include this request's earlier posts on the
      // same UTC day (23 hours apart can share one), so they are added.
      const alsoOnDay = seriesTimes
        .slice(0, index)
        .filter((earlier) => utcDayKey(earlier) === utcDayKey(time)).length;
      const refusal = await checkDailyPostLimit({
        workspaceId: context.workspace.id,
        day: time,
        mode: "schedule",
        alsoOnDay,
        viewerUserId: context.user.id,
      });
      if (refusal) {
        // The limit counts UTC days, so the UTC date is the one that is full.
        const day = time.toLocaleDateString("en-US", {
          timeZone: "UTC",
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
        });
        return NextResponse.json(
          {
            // The refusal already says the day is a UTC one; name it once (R82).
            error: `The post on ${day} (UTC) can't be scheduled. ${refusal.error.replace(/([Tt]hat day) \(UTC\)/, "$1")}`,
            code: refusal.code,
            // Create shows `error` as it is (the limits count UTC days, so a
            // local date could name the wrong day); `date` and `reason` are
            // the refused instant and the refusal alone, for other callers.
            date: time.toISOString(),
            reason: refusal.error,
          },
          { status: 429 },
        );
      }
    }
  }

  // Every post of a series is created by the one create-helper call below, in
  // its transaction; a member's series is held there too, each post keeping
  // its own time, so a failure leaves no half-held series.
  const series = seriesTimes
    ? {
        seriesId: randomUUID(),
        times: seriesTimes,
        ...(heldForApproval ? { submittedForApprovalAt: new Date() } : {}),
      }
    : undefined;

  // Q1: a Feed and Story pair is held the same way, inside the create
  // transaction, so it is never half held. R25 L3: so is a single post, so it
  // exists held for approval or not at all, never as a plain draft. The create
  // helpers write no time for a draft; the hold keeps the member's chosen one.
  const holdArgs =
    heldForApproval && !series
      ? { approvalHold: { submittedForApprovalAt: new Date(), scheduledFor: scheduledForDate } }
      : {};
  const storyArgs = storyJob ? { story: storyJob } : {};
  // Red team follow-up 2026-12-24: a member's description may not rewrite a reviewed post's photo.
  const altTextArgs =
    context.workspace.requireApproval && context.role === "member" ? { altTextNeedsOwner: true } : {};

  // Publishing needs no verified email (2026-11-09): only the person's own
  // platform accounts, connected through each platform's sign-in, receive it.

  try {
    // Create job records without executing (for background processing).
    // Reuse (mediaItemId, Roadmap Phase 2) skips MediaItem creation via
    // createPostJobForExistingMedia; the original blobUrl path is untouched.
    //
    // Team Workspaces (Task 5): both create helpers take the request's ACTIVE
    // workspace (`context.workspace.id`) explicitly, so a member posting into
    // a shared (non-personal) workspace lands the job there — visible in the
    // shared workspace's activity feed — not in their own personal workspace.
    let postJobId: string;
    // Q1: the Story job of a Feed and Story post, when the helper made one.
    let storyPostJobId: string | undefined;
    // Null for a post without a photo.
    let mediaItemId: string | null;
    // Third review of K2: the sends the helper wrote, taken back if the hand-over fails.
    let sendsWritten: WrittenSends | undefined;
    // R8-publishing M1: jobs with nothing they can send get no publish event.
    let unsent: readonly string[] = [];

    if (textOnly) {
      // No MediaItem is written: the text lives on the job (baseCaption).
      const created = await createPostJobOnly({
        userId: context.user.id,
        workspaceId: context.workspace.id,
        media: null,
        baseCaption: baseCaptionRaw,
        perPlatformOverrides,
        intent: effectiveIntent,
        scheduledFor: scheduledForDate,
        tiktokMetadata,
        youtubeMetadata,
        googleMetadata,
        ...placementArgs,
        targetPlatforms,
        ...(series ? { series } : {}),
        ...holdArgs,
        ...clientKeyArgs,
      });
      postJobId = created.postJobId;
      sendsWritten = created.sendsWritten;
      unsent = created.unsent ?? [];
      mediaItemId = null;
    } else if (usingExistingMedia) {
      // assertMediaItemReusable (posting.ts) is workspace-scoped (Task 5): any
      // member of `context.workspace.id` may attach a teammate's media.
      const created = await createPostJobForExistingMedia({
        userId: context.user.id,
        workspaceId: context.workspace.id,
        mediaItemId: body.mediaItemId as string,
        // 07d: absent keeps the reused photo's stored description.
        ...(firstAltText ? { altText: firstAltText } : {}),
        baseCaption: baseCaptionRaw,
        perPlatformOverrides,
        intent: effectiveIntent,
        scheduledFor: scheduledForDate,
        // Persisted onto the job for scheduled/draft (review B1); ignored for
        // immediate (which carries them in the event below).
        tiktokMetadata,
        youtubeMetadata,
        googleMetadata,
        ...placementArgs,
        // Task 7 — chosen platform subset; undefined = every connection.
        targetPlatforms,
        ...(series ? { series } : {}),
        ...altTextArgs,
        ...coverArgs,
        ...storyArgs,
        ...holdArgs,
        ...clientKeyArgs,
      });
      postJobId = created.postJobId;
      sendsWritten = created.sendsWritten;
      unsent = created.unsent ?? [];
      storyPostJobId = created.storyPostJobId;
      mediaItemId = created.mediaItemId;
    } else {
      // Redundant with the `hasBlobUrl` check above at runtime (this branch
      // only runs when `usingExistingMedia` is false, which — given the
      // earlier guard — guarantees `hasBlobUrl`), but TypeScript can't carry
      // that guarantee through the intermediate boolean, so this narrows
      // `storedBlobUrl` to `string` for the call below.
      if (!storedBlobUrl || !mediaFields) {
        return NextResponse.json(
          { error: "blobUrl is required" },
          { status: 400 },
        );
      }

      const created = await createPostJobOnly({
        userId: context.user.id,
        workspaceId: context.workspace.id,
        media: {
          storageLocation: storedBlobUrl,
          originalFilename: mediaFields.filename,
          mimeType: mediaFields.mimeType,
          sizeBytes: mediaFields.sizeBytes,
          ...(firstAltText ? { altText: firstAltText } : {}),
        },
        ...(extraMedia ? { extraMedia } : {}),
        baseCaption: baseCaptionRaw,
        perPlatformOverrides,
        intent: effectiveIntent,
        scheduledFor: scheduledForDate,
        // Persisted onto the job for scheduled/draft (review B1); ignored for
        // immediate (which carries them in the event below).
        tiktokMetadata,
        youtubeMetadata,
        googleMetadata,
        ...placementArgs,
        // Task 7 — chosen platform subset; undefined = every connection.
        targetPlatforms,
        ...(series ? { series } : {}),
        ...altTextArgs,
        ...coverArgs,
        ...storyArgs,
        ...holdArgs,
        ...clientKeyArgs,
      });
      postJobId = created.postJobId;
      sendsWritten = created.sendsWritten;
      unsent = created.unsent ?? [];
      storyPostJobId = created.storyPostJobId;
      mediaItemId = created.mediaItemId;
    }

    // Immediate posts trigger the background publish now. Scheduled/draft jobs
    // send NO event here (Roadmap Phase 5): a scheduled job is picked up by the
    // cron due-scanner when `scheduledFor` arrives (which materializes its
    // per-platform results from the connections that exist THEN — the review's
    // run-time-result-creation fix), and a draft is promoted via the publish
    // endpoint. The event shape is identical to the reuse path; the publisher
    // resolves media by id, so it needs no changes.
    // Approval workflow: the post was held in the create transaction (above).
    if (heldForApproval) {
      // 2026-11-01 audit: tell the owners something is waiting. Never throws.
      // A series sends this one email, not one per post, and it says so.
      await notifyOwnersOfApprovalRequest({
        workspaceId: context.workspace.id,
        workspaceName: context.workspace.name,
        submitter: context.user,
        // R74: the post just held (a series is held whole in this one call).
        held: { feedPostJobId: postJobId, ...(series ? { seriesId: series.seriesId } : {}) },
        caption: baseCaptionRaw,
        // 2026-11-01 audit (M1): the job just snapshotted exactly these
        // overrides and targets (buildPostJobCreateData), so the owners are
        // shown what the publish path will read back. A Story publishes no
        // caption, so its platform reads "Story, no caption" (2026-11-10).
        platformCaptions: withStoryCaptions(
          resolvePlatformCaptions(
            {
              baseCaption: baseCaptionRaw,
              perPlatformOverrides: perPlatformOverrides ?? null,
              publishMetadata: targetPlatforms ? { targetPlatforms } : null,
            },
            null,
          ),
          [
            ...(instagramMetadata ? (["instagram"] as const) : []),
            ...(facebookMetadata ? (["facebook_page"] as const) : []),
          ],
        ),
        // Q1: the Story job is a second item in the Queue; the email says so.
        ...(storyPostJobId && storyJob ? { alsoAsStory: storyJob.targetPlatforms } : {}),
        ...(series
          ? {
              series: {
                count: series.times.length,
                first: series.times[0],
                last: series.times[series.times.length - 1],
              },
            }
          : {}),
      });
    }

    // A held post sends NO publish event — the owner's approval does that.
    // R8-publishing M1: nor does a job whose every platform failed at creation
    // (not connected, or needs reconnecting): there is nothing for a run to do,
    // and the answer below gives those sentences at once.
    const mainSends = !unsent.includes(postJobId);
    const storySends = Boolean(storyPostJobId && storyJob && !unsent.includes(storyPostJobId));
    if (effectiveIntent === "immediate" && (mainSends || storySends)) {
      // 2026-11-01 audit: the job and its pending results are already
      // committed — if the event can't be handed to Inngest, fail those
      // results (job → failed) so it can't hang "publishing", and say so.
      try {
        // 2026-11-01 scale audit (jobs H6 + H1): a stable event id (a duplicate
        // send of this job is dropped), the ACTIVE workspace for the shared
        // concurrency key, and `immediate` for the "Post now" priority.
        const mainEvent = buildPublishEvent(
          {
            postJobId,
            userId: context.user.id,
            workspaceId: context.workspace.id,
            mediaItemId,
            baseCaption: baseCaptionRaw,
            perPlatformOverrides: perPlatformOverrides ?? null,
            tiktokMetadata,
            youtubeMetadata,
            googleMetadata,
            ...placementArgs,
          },
          { immediate: true },
        );
        // Q1: the Story job's event goes in the same send, so both start or
        // neither does. It carries only the Story platforms' options.
        const storyEvent =
          storySends && storyPostJobId && storyJob
            ? buildPublishEvent(
                {
                  postJobId: storyPostJobId,
                  userId: context.user.id,
                  workspaceId: context.workspace.id,
                  mediaItemId,
                  baseCaption: baseCaptionRaw,
                  perPlatformOverrides: perPlatformOverrides ?? null,
                  ...(storyJob.instagramMetadata ? { instagramMetadata: storyJob.instagramMetadata } : {}),
                  ...(storyJob.facebookMetadata ? { facebookMetadata: storyJob.facebookMetadata } : {}),
                },
                { immediate: true },
              )
            : null;
        const events = [...(mainSends ? [mainEvent] : []), ...(storyEvent ? [storyEvent] : [])];
        await inngest.send(events.length === 1 ? events[0] : events);
      } catch (dispatchError: unknown) {
        logger.error("[POST /api/posts] Couldn't dispatch the publish event", {
          error: dispatchError,
          postJobId,
          ...(storyPostJobId ? { storyPostJobId } : {}),
          userId: context.user.id,
          workspaceId: context.workspace.id,
        });
        // KK4: the post exists, so marking its results is best-effort; a throw
        // here must not become the 500 that invites a second copy. A job left
        // pending is failed by the stuck-job reconciler (scheduledScanner.ts).
        const marked: string[] = [];
        for (const id of storyPostJobId ? [postJobId, storyPostJobId] : [postJobId]) {
          try {
            await failPendingPostJobResults(id, DISPATCH_FAILURE);
            marked.push(id);
          } catch (markError: unknown) {
            logger.error("[POST /api/posts] Couldn't mark the undispatched results failed", {
              error: markError,
              postJobId: id,
              workspaceId: context.workspace.id,
            });
          }
        }
        const resultsMarked = marked.length === (storyPostJobId ? 2 : 1);
        // A job whose results were marked failed won't publish, so it counts
        // toward no day until it is retried. One left pending may still
        // publish (the send may have arrived), so its count stays, as for any
        // post the stuck-job reconciler later fails.
        if (sendsWritten) {
          const withdrawn = sendsWritten.postJobIds.filter((id) => marked.includes(id));
          if (withdrawn.length > 0) await withdrawSend({ ...sendsWritten, postJobIds: withdrawn });
        }
        return NextResponse.json(
          {
            code: DISPATCH_FAILURE.errorCode,
            error: DISPATCH_FAILURE.errorMessage,
            postJobId,
            // Create says the post can show as publishing for a while first.
            ...(resultsMarked ? {} : { resultsMarked: false }),
          },
          { status: 503 },
        );
      }
    }

    // The sentence for a post that was created and sent (or saved) as asked.
    function createdMessage(): string {
      return series
        ? heldForApproval
          ? `Sent for approval: ${series.times.length} posts. An owner will review each one before it publishes.`
          : `${series.times.length} posts scheduled.`
        : heldForApproval
        ? "Sent for approval — an owner will review it before it publishes."
        : intent === "draft"
          ? "Draft saved."
          : intent === "scheduled"
            ? "Post scheduled."
            : textOnly
              ? "Publishing in progress."
              : "Publishing in progress. Large videos may take a few minutes.";
    }

    // What the answer says of a post that exists, whatever fails below.
    const known = {
      // Approval workflow: lets the composer tell the member their post is
      // queued for review rather than published/scheduled.
      ...(heldForApproval ? { awaitingApproval: true } : {}),
      // Repeat: `postJob` is the first post of the series.
      ...(series ? { series: { id: series.seriesId, count: series.times.length } } : {}),
      // Q1: Feed and Story made a second job; `postJob` is the feed one.
      ...(storyPostJobId ? { storyPostJobId } : {}),
    };

    // R25 L3: the create has committed (and a Post now was handed off), so these
    // reads only describe the post. A failure answers 200 with what is known:
    // a 500 would tell Create nothing was created, and a second press would
    // post a second copy everywhere.
    let postJob: Awaited<ReturnType<typeof prisma.postJob.findUnique>>;
    let results: Awaited<ReturnType<typeof prisma.postJobResult.findMany>>;
    let storyResults: typeof results;
    try {
      // Return immediately - job runs in background
      postJob = await prisma.postJob.findUnique({
        where: { id: postJobId },
      });
      results = await prisma.postJobResult.findMany({
        where: { postJobId },
      });
      // G1 review: a "Post now" writes a failed row for each chosen platform whose
      // connection needs reconnecting or is gone (posting.ts). Say which, across
      // the feed and Story jobs, so Create can warn instead of "Post queued".
      // R10-client-journey L1: a member reads the owner's step, not Settings.
      storyResults =
        effectiveIntent === "immediate" && storyPostJobId
          ? await prisma.postJobResult.findMany({ where: { postJobId: storyPostJobId } })
          : [];
    } catch (readError: unknown) {
      logger.error("[POST /api/posts] Created, but couldn't read it back for the answer", {
        error: readError,
        postJobId,
        ...(storyPostJobId ? { storyPostJobId } : {}),
        userId: context.user.id,
        workspaceId: context.workspace.id,
      });
      // Without the rows the platforms and reasons are unknown, but not that
      // nothing was handed off: Create warns "Not posted" as it would have.
      const nothingSent = effectiveIntent === "immediate" && !mainSends && !storySends;
      const nothingSentText = "The post was saved, but none of its platforms could be sent. Open Activity to see why.";
      return NextResponse.json({
        postJob: null,
        results: [],
        postJobId,
        message: nothingSent ? nothingSentText : createdMessage(),
        ...known,
        ...(nothingSent ? { allFailed: true, notSentText: nothingSentText } : {}),
      });
    }
    const upFront =
      effectiveIntent === "immediate"
        ? notSentAtCreation([...results, ...storyResults])
        : { allFailed: false, notSent: [] };
    const notSent = upFront.notSent.map((entry) => ({
      ...entry,
      message: sentenceForRecipient(
        [...results, ...storyResults].find((row) => row.platform === entry.platform && row.status === "failed")
          ?.errorMessage ?? null,
        entry.platform,
        context.role,
      ),
    }));

    const message = upFront.allFailed ? notSentSentence(upFront.notSent, true, context.role) : createdMessage();

    // SEC-1 (post-release review Task C): project to the display-safe DTOs —
    // the raw rows carry userId/workspaceId/publishMetadata (job) and
    // socialConnectionId/errorCode (results). `postJob` is `PostJob | null`
    // per findUnique's type; it can't actually be null right after this job
    // was just created, but guard anyway so a theoretical race can't crash
    // toPostJobDetailDto — preserving today's `{ postJob: null, results: [],
    // message }` envelope in that case.
    return NextResponse.json({
      postJob: postJob ? toPostJobDetailDto(postJob) : null,
      results: postJob ? results.map(toPostJobResultSummaryDto) : [],
      message,
      ...known,
      // G1 review: platforms not sent, and whether nothing was sent at all.
      ...(notSent.length > 0
        ? { notSent, notSentText: notSentSentence(upFront.notSent, upFront.allFailed, context.role) }
        : {}),
      ...(upFront.allFailed ? { allFailed: true } : {}),
    });
  } catch (error: unknown) {
    // R105-A: two requests with one key raced and the unique index refused this
    // one; its transaction rolled back whole (file, jobs, reserved runs).
    if (clientKey && isClientKeyConflict(error)) {
      const existing = await findPostByClientKey(context.workspace.id, clientKey).catch(() => null);
      if (existing) return NextResponse.json(alreadyCreatedBody(existing));
    }
    // Review of T1, item 1: a daily limit refused the post as it was reserved,
    // inside the create transaction, so nothing was created.
    if (error instanceof FreeRunRefusedError) {
      await error.notifyOperator();
      return NextResponse.json({ error: error.refusal.error, code: error.refusal.code }, { status: 429 });
    }
    // R9-new-customer L2: today's limits couldn't be checked (lock timeout,
    // database error); the create transaction rolled back, so nothing exists.
    if (error instanceof LimitCheckFailedError) {
      logger.error("[POST /api/posts] Couldn't check today's limits; nothing created", {
        error: error.cause,
        workspaceId: context.workspace.id,
      });
      return NextResponse.json({ error: error.refusal.error, code: error.refusal.code }, { status: 503 });
    }
    if (error instanceof Error && error.message === "NO_CONNECTIONS") {
      return NextResponse.json(
        {
          error: "No connected platforms",
          code: "NO_CONNECTIONS",
          // R11-publishing L1: only the owner can connect one.
          message: noConnectionsMessage("create", context.role),
        },
        { status: 400 },
      );
    }

    // Thrown by the create helpers: the stored media can't go to a requested
    // platform (reuse path), nothing connected can publish this media, or a
    // connected TikTok is implicitly targeted without a privacy level.
    if (error instanceof PostTargetingError) {
      return postTargetingErrorResponse(error);
    }

    if (error instanceof AltTextInUseError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }

    if (error instanceof MediaItemUnavailableError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 404 },
      );
    }

    logger.error("[POST /api/posts] Unexpected error", {
      error,
      usingExistingMedia,
      userId: context.user.id,
      workspaceId: context.workspace.id,
    });
    return NextResponse.json(
      { error: POST_NOT_CREATED_MESSAGE },
      { status: 500 },
    );
  }
}
