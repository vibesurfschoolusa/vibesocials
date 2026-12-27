import type { Platform, Prisma } from "@prisma/client";

import { buildCaptionWithFooter, type CaptionFooterUser } from "@/lib/captionFooter";
import { prisma } from "@/lib/db";
import { hashInviteToken } from "@/lib/inviteToken";
import { logger } from "@/lib/logger";
import { buildPlatformPreview, reviewShortenedLine, shortenedPlatforms } from "@/lib/platformPreview";
import { platformAcceptsTextOnly } from "@/lib/platformLimits";
import { PLATFORM_ORDER, platformCaptionEntries, platformLabel } from "@/lib/platforms";
import { chosenPlatforms } from "@/lib/chosenPlatforms";
import {
  DAY_MS,
  REVIEW_CHANGE_SHOWN_DAYS,
  REVIEW_LIST_MAX,
  isReviewLinkTokenShape,
  reviewWindowEnd,
  type ReviewPostDTO,
} from "@/lib/reviewLink";
import { STORY_NO_CAPTION, storyListing, storyPlatformsOf } from "@/lib/storyPlacement";
import { billingFieldsSelect } from "@/lib/billing";
import { planIncludes } from "@/lib/planFeatures";
import { withOperatorOwnership, workspaceBlock } from "@/lib/workspaceStatus";
import { resolvePlatformCaptions } from "@/server/jobs/posting";
import { buildClientChangeRequestEmail, type ChangeRequestItem } from "@/server/notifications/clientChangeRequestEmail";
import { sendEmail } from "@/server/notifications/email";
import { OWNER_EMAIL_WINDOW_MS, sendWithinWindow } from "@/server/notifications/ownerEmailWindow";

/**
 * Client review link (2026-11-10), server side: resolving a token from the URL
 * to its link, the list the public page shows, and the owners' email when the
 * client asks for a change.
 */

export type ActiveReviewLink = {
  id: string;
  workspaceId: string;
  workspaceName: string;
};

/**
 * The active link a raw token names, or null. Unknown and revoked both give
 * null, so every caller answers them the same way. The public routes take the
 * workspace from this, never from the request. A paused workspace's link is not
 * active either (workspaceBlock) until it is resumed; the client is not told why.
 */
export async function findActiveReviewLink(token: string): Promise<ActiveReviewLink | null> {
  if (!isReviewLinkTokenShape(token)) return null;
  const row = await prisma.workspaceReviewLink.findUnique({
    where: { tokenHash: hashInviteToken(token) },
    select: {
      id: true,
      workspaceId: true,
      revokedAt: true,
      // 21a: the plan columns too, only with billing on.
      workspace: { select: { name: true, pausedAt: true, pausedReason: true, ...billingFieldsSelect() } },
    },
  });
  if (!row || row.revokedAt) return null;
  // R93-F: billed by hand (an operator among the owners) is never ended.
  const workspace = await withOperatorOwnership(row.workspaceId, row.workspace);
  if (workspaceBlock(workspace)) return null;
  // P1: without the plan feature the link is paused, answered as inactive; never revoked.
  if (!planIncludes(workspace, "clientLinks")) return null;
  return { id: row.id, workspaceId: row.workspaceId, workspaceName: row.workspace.name };
}

/**
 * The columns the list reads. No user, no workspace, no results: the captions
 * and the targets are read here only to work out what the page shows, and the
 * raw rows never leave this module.
 */
const REVIEW_POST_SELECT = {
  id: true,
  status: true,
  // The version an approval is pinned to.
  updatedAt: true,
  scheduledFor: true,
  baseCaption: true,
  perPlatformOverrides: true,
  publishMetadata: true,
  clientApprovedAt: true,
  clientChangeRequestedAt: true,
  clientNote: true,
  // F6: set on the Story job of a Feed and Story post.
  storyOfPostJobId: true,
  // Null for a post without a file (2026-11-10).
  mediaItemId: true,
  mediaItem: {
    select: { baseCaption: true, perPlatformOverrides: true, storageLocation: true, mimeType: true },
  },
} satisfies Prisma.PostJobSelect;

type ReviewPostRow = Prisma.PostJobGetPayload<{ select: typeof REVIEW_POST_SELECT }>;

/** What the client sees in place of the caption when nothing of it is published. */
const REVIEW_STORY_ONLY_LINE = "This goes out as a Story, with no caption.";

/**
 * F6: one card of the page. A Feed and Story post is two jobs; the page shows
 * the feed one with `alsoStory`, the line that names its Story, and no card of
 * its own for the Story. Absent on every other card.
 */
/**
 * `shortened` (R88-P): the platforms that get a shortened caption ("X and
 * Google Business Profile get a shortened version."), shown under the caption,
 * apart from it; absent when nothing is cut.
 */
export type ReviewCardDTO = ReviewPostDTO & { alsoStory?: string; shortened?: string };

type PairFacts = { id: string; storyOfPostJobId: string | null; scheduledFor: Date | null };

/**
 * F6: the other half of a Feed and Story post that a client decision on `job`
 * also takes: the Story of a feed post, or the feed post of a Story, while it
 * is in the link's workspace, still scheduled and at the same time. A half the
 * owner cancelled, published, deleted or moved is not taken, so the decision
 * acts on what is left. The page folds a Story into its feed card by the same
 * rule (foldStoryPairs), so a decision takes exactly what the card showed.
 */
export function storyPairWhere(workspaceId: string, job: PairFacts): Prisma.PostJobWhereInput {
  return {
    workspaceId,
    status: "scheduled",
    scheduledFor: job.scheduledFor,
    id: { not: job.id },
    OR: [{ storyOfPostJobId: job.id }, ...(job.storyOfPostJobId ? [{ id: job.storyOfPostJobId }] : [])],
  };
}

function sameTime(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

/** "Instagram and Facebook Page". */
function joinLabels(labels: string[]): string {
  return labels.length <= 1 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/**
 * F6: each Story whose feed post is listed with the same status and time,
 * keyed by that feed post's id. Any other Story (its feed post gone, ended,
 * moved, or in another state) stays a card of its own, as before.
 */
function foldStoryPairs(rows: ReviewPostRow[]): Map<string, ReviewPostRow> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const storyOf = new Map<string, ReviewPostRow>();
  for (const row of rows) {
    const feed = row.storyOfPostJobId ? byId.get(row.storyOfPostJobId) : undefined;
    if (feed && feed.status === row.status && sameTime(feed.scheduledFor, row.scheduledFor)) {
      storyOf.set(feed.id, row);
    }
  }
  return storyOf;
}

/** The line on a feed card for its Story: the Story's own platforms. */
function alsoStoryLine(story: ReviewPostRow): string {
  const targets = chosenPlatforms(story.publishMetadata);
  const stories = storyPlatformsOf(story.publishMetadata).filter((p) => !targets || targets.includes(p));
  return stories.length ? `Also as a Story on ${joinLabels(stories.map(platformLabel))}` : "Also as a Story";
}

/**
 * Rows each query reads: a card may hold two (a feed post and its folded
 * Story), and one row more tells whether any card is left out.
 */
const REVIEW_ROWS_TAKE = 2 * REVIEW_LIST_MAX + 1;

/** The order the page lists cards in: by time, the ones without a time last. */
function cardOrder(a: { scheduledFor: string | null; id: string }, b: { scheduledFor: string | null; id: string }): number {
  return (a.scheduledFor ?? "￿").localeCompare(b.scheduledFor ?? "￿") || a.id.localeCompare(b.id);
}

/**
 * What the public page lists for a workspace: its scheduled posts in the next
 * 60 days and the drafts its client asked to change in the last 30 days,
 * merged in time order. At most 100 scheduled cards (R7-client-journey L5:
 * counted after a Story is folded into its feed post's card, so the cut
 * never parts a pair); every change-requested draft is shown and none
 * counts. `more` says whether scheduled cards were left out, so the page
 * can say so (review-link-view.tsx). Only drafts and scheduled
 * posts are ever asked for, so a published, failed or cancelled post cannot
 * appear. A change request is cleared when the post is scheduled again, so a
 * draft that still carries one was not.
 */
export async function listReviewPosts(
  workspaceId: string,
  now: Date,
): Promise<{ posts: ReviewCardDTO[]; more: boolean }> {
  const scheduled = await prisma.postJob.findMany({
    where: {
      workspaceId,
      status: "scheduled",
      scheduledFor: { gte: now, lte: reviewWindowEnd(now) },
    },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    take: REVIEW_ROWS_TAKE,
    select: REVIEW_POST_SELECT,
  });
  const changed = await prisma.postJob.findMany({
    where: {
      workspaceId,
      status: "draft",
      clientChangeRequestedAt: { gte: new Date(now.getTime() - REVIEW_CHANGE_SHOWN_DAYS * DAY_MS) },
    },
    orderBy: [{ clientChangeRequestedAt: "desc" }, { id: "asc" }],
    take: REVIEW_ROWS_TAKE,
    select: REVIEW_POST_SELECT,
  });
  const listed: ReviewPostRow[] = [...scheduled, ...changed];
  if (listed.length === 0) return { posts: [], more: false };
  // F6: a Story folded into its feed post's card has no card of its own.
  const storyOf = foldStoryPairs(listed);
  const folded = new Set(Array.from(storyOf.values(), (row) => row.id));
  const cards = listed.filter((row) => !folded.has(row.id));
  // Only scheduled cards are cut and counted: a draft the client asked to
  // change always shows, so the client sees their request is still open.
  // A pair folds only within one status, so the cut parts no pair.
  const scheduledCards = cards
    .filter((row) => row.status === "scheduled")
    .sort((a, b) => cardOrder(cardKey(a), cardKey(b)));
  const more = scheduledCards.length > REVIEW_LIST_MAX;
  const rows = [...scheduledCards.slice(0, REVIEW_LIST_MAX), ...cards.filter((row) => row.status !== "scheduled")];

  // Only a post with several photos has rows. The client sees every photo they approve.
  const photoRows = await prisma.postJobMedia.findMany({
    where: { postJobId: { in: rows.map((row) => row.id) } },
    orderBy: { position: "asc" },
    select: { postJobId: true, mediaItem: { select: { storageLocation: true } } },
  });
  const photosById = new Map<string, string[]>();
  for (const { postJobId, mediaItem } of photoRows) {
    photosById.set(postJobId, [...(photosById.get(postJobId) ?? []), mediaItem.storageLocation]);
  }

  // A post with no chosen platforms goes to whatever is connected when it publishes.
  let connected: Platform[] = [];
  if (rows.some((row) => chosenPlatforms(row.publishMetadata) === null)) {
    const connections = await prisma.socialConnection.findMany({
      where: { workspaceId },
      select: { platform: true },
    });
    const present = new Set(connections.map((c) => c.platform));
    connected = PLATFORM_ORDER.filter((p) => present.has(p));
  }

  // The footer the publisher adds to every caption (inngest-functions.ts). The
  // website, its Website line and the hashtags go out with every post, so they
  // may appear in the text; the
  // tracking-tags flag only decides whether each platform's link is tagged, as
  // it is at publish time. Nothing else of the workspace is read.
  const footer: CaptionFooterUser =
    (await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { companyWebsite: true, defaultHashtags: true, trackWebsiteLinks: true, websiteLine: true },
    })) ?? {};

  const posts = rows.map((row): ReviewCardDTO => {
    // Only a draft is on hold. A scheduled post always gets its buttons, whatever
    // its client columns say (every write that schedules a post clears them).
    const changeRequested = row.status === "draft" && row.clientChangeRequestedAt !== null;
    const caption = row.baseCaption ?? row.mediaItem?.baseCaption ?? "";
    // A post without a file goes only to the connected platforms that take text alone.
    const textPost = row.mediaItemId === null;
    const targets =
      chosenPlatforms(row.publishMetadata) ?? (textPost ? connected.filter(platformAcceptsTextOnly) : connected);
    // A Story publishes no caption, so none may be shown as going out.
    // Only a platform the post goes to: a Story choice for any other adds nothing.
    const stories: Platform[] = storyPlatformsOf(row.publishMetadata).filter((p) => targets.includes(p));
    const overrides = resolvePlatformCaptions(row, row.mediaItem);
    const listing = storyListing(targets, overrides, stories);
    // R88-P item 6: under the caption, the platforms that get a shortened
    // version, by the rule Create's preview uses ("Will be shortened").
    const shortened = reviewShortenedLine(
      shortenedPlatforms({ platforms: targets, caption, overrides, user: footer, storyOnly: stories }),
    );
    const story = storyOf.get(row.id);
    const photos = photosById.get(row.id);
    // A pair reads as approved only when the client's approval is on both halves.
    const approved = row.clientApprovedAt !== null && (!story || story.clientApprovedAt !== null);
    return {
      id: row.id,
      scheduledFor: row.scheduledFor?.toISOString() ?? null,
      platforms: listing.platformLabels,
      caption: listing.storyOnly ? REVIEW_STORY_ONLY_LINE : buildCaptionWithFooter(caption, footer),
      // Each platform's own text as that platform posts it: footer added, X
      // without @-mentions, cut to the platform's length (lib/platformPreview.ts).
      platformCaptions: platformCaptionEntries(listing.platformCaptions).map(({ platform, label, text }) => ({
        label,
        // The Story entry is a fixed note, not caption text: no footer, no cut.
        text:
          stories.includes(platform) && text === STORY_NO_CAPTION
            ? text
            : buildPlatformPreview({ platform, caption, override: text, user: footer }).rendered,
      })),
      media: row.mediaItem
        ? { url: row.mediaItem.storageLocation, mimeType: row.mediaItem.mimeType }
        : null,
      mediaCount: textPost ? 0 : (photos?.length ?? 1),
      ...(photos ? { photos } : {}),
      state: changeRequested ? "change_requested" : approved ? "approved" : "none",
      note: changeRequested ? row.clientNote : null,
      version: row.updatedAt.toISOString(),
      ...(story ? { alsoStory: alsoStoryLine(story) } : {}),
      ...(shortened && !listing.storyOnly ? { shortened } : {}),
    };
  });

  return { posts: posts.sort(cardOrder), more };
}

function cardKey(row: ReviewPostRow): { scheduledFor: string | null; id: string } {
  return { scheduledFor: row.scheduledFor?.toISOString() ?? null, id: row.id };
}

/** How long the owners' email may run before the caller carries on (as uploadLink.ts). */
const NOTIFY_TIMEOUT_MS = 5_000;

type ClientChangeNotice = {
  postJobId: string;
  workspaceId: string;
  workspaceName: string;
  /** R124-F: the link the request came through; each owner's email window is per link. */
  linkId: string;
  note: string;
  requestedAt: Date;
  /** F6: the request also pulled back the post's Story; the email names both. */
  withStory?: boolean;
};

/** Most rows of waiting change requests one email reads; past it the count says "at least". */
const CHANGE_ROWS_TAKE = 500;

/** A post held for a change request, as the owners' email names it. */
type WaitingChange = ChangeRequestItem & { id: string; requestedAt: Date };

/**
 * R124-F: every post still held for a change the client asked for in the
 * last REVIEW_CHANGE_SHOWN_DAYS (what the review page shows), newest first,
 * with a Story pulled back with its post folded into it (F6). A post the
 * owner scheduled again or deleted is not here.
 */
async function waitingChanges(args: ClientChangeNotice, now: Date): Promise<{ posts: WaitingChange[]; more: boolean }> {
  const { workspaceId } = args;
  const rows = await prisma.postJob.findMany({
    where: {
      workspaceId,
      status: "draft",
      clientChangeRequestedAt: { gte: new Date(now.getTime() - REVIEW_CHANGE_SHOWN_DAYS * DAY_MS) },
    },
    orderBy: [{ clientChangeRequestedAt: "desc" }, { id: "asc" }],
    take: CHANGE_ROWS_TAKE,
    select: {
      id: true,
      storyOfPostJobId: true,
      scheduledFor: true,
      baseCaption: true,
      clientNote: true,
      clientChangeRequestedAt: true,
      mediaItem: { select: { baseCaption: true } },
    },
  });
  const ids = new Set(rows.map((row) => row.id));
  const foldedStory = new Set(
    rows.flatMap((row) => (row.storyOfPostJobId && ids.has(row.storyOfPostJobId) ? [row.storyOfPostJobId] : [])),
  );
  const posts = rows
    .filter((row) => !(row.storyOfPostJobId && ids.has(row.storyOfPostJobId)))
    .map((row): WaitingChange => ({
      id: row.id,
      requestedAt: row.clientChangeRequestedAt ?? now,
      scheduledFor: row.scheduledFor,
      caption: row.baseCaption ?? row.mediaItem?.baseCaption ?? "",
      note: row.clientNote ?? "",
      ...(foldedStory.has(row.id) || (row.id === args.postJobId && args.withStory) ? { withStory: true } : {}),
    }));
  return { posts, more: rows.length >= CHANGE_ROWS_TAKE };
}

/**
 * R124-F review: each owner's "named up to" mark for a workspace: the newest
 * request time among the posts the last email that went to them named (not
 * the read's time: a request stamped before the read but committed after it
 * must still be named). Per workspace, not per link, as the list it is
 * compared with: a replaced link must not make old requests new. Kept in one
 * RateLimitEntry row, the time in its expiry less the keep (as
 * STORAGE_MEASUREMENT_KEY in usage/storageCeiling.ts; no schema change), and
 * kept as long as a request is listed (REVIEW_CHANGE_SHOWN_DAYS).
 */
const NAMED_MARK_KEEP_MS = REVIEW_CHANGE_SHOWN_DAYS * DAY_MS;

function namedMarkKey(ownerId: string, workspaceId: string): string {
  return `${ownerId}:client-change-email-named/${workspaceId}`;
}

const isUniqueConflict = (error: unknown) => (error as { code?: unknown } | null)?.code === "P2002";

/** The mark, or null when there is none or it can't be read: then every waiting request is new. */
async function namedUpTo(key: string): Promise<Date | null> {
  try {
    const row = await prisma.rateLimitEntry.findUnique({ where: { key }, select: { expiresAt: true } });
    const at = row?.expiresAt ? new Date(row.expiresAt).getTime() - NAMED_MARK_KEEP_MS : NaN;
    return Number.isFinite(at) ? new Date(at) : null;
  } catch (error) {
    logger.warn("[review-link] Couldn't read when an owner was last emailed about change requests; all count as new", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Moves the mark forward to `namedUpTo`, never back: two sends that overlap
 * may finish in either order. A guarded update, else a create; a create that
 * finds the row (another send wrote it meanwhile) runs the guarded update
 * again. Never throws: a failed write only makes the next email count more
 * requests as new.
 */
async function markNamed(key: string, namedUpTo: Date): Promise<void> {
  const expiresAt = new Date(namedUpTo.getTime() + NAMED_MARK_KEEP_MS);
  const forward = () =>
    prisma.rateLimitEntry.updateMany({ where: { key, expiresAt: { lt: expiresAt } }, data: { expiresAt } });
  try {
    if ((await forward()).count > 0) return;
    try {
      await prisma.rateLimitEntry.create({ data: { key, count: 1, expiresAt } });
    } catch (error) {
      // The row is there (as new or newer, or written just now): move it forward if it is older.
      if (!isUniqueConflict(error)) throw error;
      await forward();
    }
  } catch (error) {
    logger.warn("[review-link] Couldn't record that an owner was emailed about change requests", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function sendClientChangeEmails(args: ClientChangeNotice): Promise<void> {
  const { postJobId, workspaceId } = args;
  const { posts, more } = await waitingChanges(args, new Date());
  // Nothing waiting (the post was scheduled again or deleted already): nothing to say.
  if (posts.length === 0) return;

  const owners = await prisma.workspaceMember.findMany({
    where: { workspaceId, role: "owner" },
    select: { user: { select: { id: true, email: true, timeZone: true } } },
  });
  // R74's rule: a used window holds this email back only while another post
  // asked about within the window is still waiting (this one's Story is
  // folded into it); otherwise the owner would have nothing to open.
  const windowStart = Date.now() - OWNER_EMAIL_WINDOW_MS;
  const othersWaiting = async () =>
    posts.some((post) => post.id !== postJobId && post.requestedAt.getTime() >= windowStart);
  const requestKey = args.requestedAt.toISOString();
  for (const owner of owners) {
    const markKey = namedMarkKey(owner.user.id, workspaceId);
    await sendWithinWindow(owner.user.id, `client-change-email/${workspaceId}/${args.linkId}`, othersWaiting, async () => {
      // New: asked after the newest request this owner's last email named,
      // the held ones included. The rest still waiting were named before and are counted.
      const since = await namedUpTo(markKey);
      const fresh = since ? posts.filter((post) => post.requestedAt.getTime() > since.getTime()) : posts;
      // Nothing new for this owner: no email, and the window is given back.
      if (fresh.length === 0) return false;
      const sent = await sendEmail(
        {
          to: owner.user.email,
          // One email per owner: the posts' times are shown in each owner's own zone (F4).
          ...buildClientChangeRequestEmail({
            workspaceId,
            workspaceName: args.workspaceName,
            timeZone: owner.user.timeZone ?? null,
            posts: fresh,
            earlier: posts.length - fresh.length,
            ...(more ? { more: true } : {}),
            appUrl: process.env.NEXTAUTH_URL ?? "",
          }),
        },
        { idempotencyKey: `client-change/${postJobId}/${requestKey}/${owner.user.id}` },
      );
      if (sent) {
        await markNamed(markKey, new Date(Math.max(...fresh.map((post) => post.requestedAt.getTime()))));
      }
      return sent;
    });
  }
}

/**
 * Email the owners that the client asked for a change. Follows
 * notifyOwnersOfClientUpload: the per-owner idempotency key (the post and the
 * request time) stops a repeat, it never throws, and it stops waiting after 5
 * seconds. The decision route runs it after the response, so it never delays
 * or fails the client's request.
 *
 * R124-F: grouped per owner and link by the approval requests' 10-minute
 * window (sendWithinWindow). Change requests are essential email with no
 * per-workspace share of the day's allowance, so one email per request let
 * one client's 25 requests use the day for every customer. The first request
 * is emailed at once; one made while the window is used and another request
 * of it still waits gets no email of its own. Each email names the requests
 * since the owner's previous one (the held ones fold in) and counts the
 * earlier ones still waiting. The Queue shows each one as soon as it is asked.
 */
export async function notifyOwnersOfClientChange(args: ClientChangeNotice): Promise<void> {
  const { postJobId, workspaceId } = args;
  const work = sendClientChangeEmails(args).then(
    () => "sent" as const,
    (error: unknown) => {
      logger.error("[review-link] Couldn't email the owners about a change request (ignored)", {
        error,
        postJobId,
        workspaceId,
      });
      return "failed" as const;
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), NOTIFY_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([work, timeout])) === "timeout") {
      logger.error("[review-link] Emailing the owners took too long; carrying on", {
        postJobId,
        workspaceId,
        timeoutMs: NOTIFY_TIMEOUT_MS,
      });
    }
  } finally {
    clearTimeout(timer);
  }
}
