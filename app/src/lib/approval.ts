import type { Platform, PostJobStatus, Prisma } from "@prisma/client";

import type { notifyOwnersOfApprovalRequest } from "@/server/notifications/approvalRequested";
import type { resolvePlatformCaptions } from "@/server/jobs/posting";

import { altTextOf, ALT_TEXT_MAX } from "./altText";
import { buildCaptionWithFooter, type CaptionFooterUser } from "./captionFooter";
import { chosenPlatforms } from "./chosenPlatforms";
import type { PublishDetail } from "./googlePostOptions";
import { platformAcceptsTextOnly } from "./platformLimits";
import { PLATFORM_ORDER } from "./platforms";
import type { PostJobIntent } from "./scheduling";
import { storyOnlyCaptionNote, storyPlatformsOf, withStoryCaptions } from "./storyPlacement";

/**
 * Approval workflow (2026-07-26 plan). A held post is an ordinary `draft`
 * carrying `submittedForApprovalAt` — deliberately NOT a new PostJobStatus,
 * which would break every exhaustive Record<PostJobStatus, …> and status set
 * in the codebase (see the schema comment on the PostJobStatus enum).
 */

/**
 * Should this newly created post be held for owner approval instead of
 * publishing/scheduling? Only a MEMBER's post that would actually go out is
 * held: an owner IS the approver, and a draft publishes nothing on its own.
 */
export function shouldHoldForApproval(input: {
  role: "owner" | "member";
  requireApproval: boolean;
  intent: PostJobIntent;
}): boolean {
  if (!input.requireApproval) return false;
  if (input.role === "owner") return false;
  return input.intent !== "draft";
}

export type ApprovalState = "none" | "pending" | "approved" | "rejected";

/** Approval state derived from the job's own columns (no extra enum). */
export function deriveApprovalState(job: {
  submittedForApprovalAt: Date | string | null;
  approvedAt: Date | string | null;
  status: PostJobStatus;
}): ApprovalState {
  if (!job.submittedForApprovalAt) return "none";
  if (job.approvedAt) return "approved";
  // Submitted, never approved, and cancelled => the owner rejected it.
  if (job.status === "cancelled") return "rejected";
  return "pending";
}

/** Only an owner may decide, and only an undecided submission. */
export function canDecideApproval(input: {
  role: "owner" | "member";
  state: ApprovalState;
}): boolean {
  return input.role === "owner" && input.state === "pending";
}

/**
 * What approving should do: honor the member's chosen time when it is still
 * far enough out, else publish immediately — a post whose slot passed while
 * awaiting approval must not silently never go out.
 */
export function approvalOutcome(
  job: { scheduledFor: Date | string | null },
  now: Date,
  bufferMs: number,
): "schedule" | "publish_now" {
  if (!job.scheduledFor) return "publish_now";
  const target = new Date(job.scheduledFor).getTime();
  if (Number.isNaN(target)) return "publish_now";
  return target >= now.getTime() + bufferMs ? "schedule" : "publish_now";
}

/*
 * 2026-11-01 audit — server-side enforcement. The create-time hold above was
 * the ONLY gate, so a member could publish a plain draft, publish a pending
 * post, or edit an approved scheduled post and have the cron publish the
 * unreviewed text. Every rule the publish/edit/approval/cancel routes apply is
 * below; the routes only translate the outcome into a write + HTTP response.
 */

type Role = "owner" | "member";

/** The columns every approval rule reads off a PostJob. */
export interface ApprovalFacts {
  status: PostJobStatus;
  submittedForApprovalAt: Date | string | null;
  approvedAt: Date | string | null;
}

/**
 * Is this post HELD — a `draft` submitted for approval and not yet decided?
 * Stricter than `deriveApprovalState(job) === "pending"`, which also matches a
 * submitted-but-unapproved row that is no longer a draft (e.g. a `scheduled`
 * row the pre-fix publish route produced); only a held draft can be decided,
 * and only a held draft blocks publishing as "awaiting approval".
 */
export function isHeldForApproval(job: ApprovalFacts): boolean {
  return job.status === "draft" && deriveApprovalState(job) === "pending";
}

/**
 * Does this caller need an owner's approval before this job may go out?
 * Owners never do (they ARE the approvers), and a post an owner already
 * approved doesn't need it again.
 */
export function needsApproval(input: {
  requireApproval: boolean;
  role: Role;
  approvedAt: Date | string | null;
}): boolean {
  return input.requireApproval && input.role === "member" && input.approvedAt == null;
}

/**
 * What `POST /api/posts/[id]/publish` does for this caller + job:
 *  - `proceed` — the normal publish/schedule path (whose own status guards
 *    still 409 a running or finished job). If the post is still pending (e.g.
 *    held before the owner turned approval off), the claim releases the hold
 *    in the same write — see {@link releaseApprovalHoldData}.
 *  - `awaiting_approval` — a member's post is already held; publishing it is
 *    refused.
 *  - `approve_instead` — ruling R10: an OWNER publishing or scheduling a held
 *    post while approval is on. Refused: it must be decided through the
 *    approval route (Approve / Reject), which records the decision and tells
 *    the member.
 *  - `submit` — a plain draft, or a scheduled post nobody approved, is SUBMITTED
 *    for approval instead of published. A scheduled row is judged by its status
 *    (not by `submittedForApprovalAt`), so even a submitted-but-unapproved
 *    scheduled row left by the pre-fix bypass is pulled back off the cron.
 */
export function publishApprovalAction(input: {
  requireApproval: boolean;
  role: Role;
  job: ApprovalFacts;
}): "proceed" | "awaiting_approval" | "approve_instead" | "submit" {
  const { requireApproval, role, job } = input;
  if (needsApproval({ requireApproval, role, approvedAt: job.approvedAt })) {
    if (isHeldForApproval(job)) return "awaiting_approval";
    if (job.status === "draft" || job.status === "scheduled") return "submit";
    return "proceed";
  }
  if (requireApproval && role === "owner" && isHeldForApproval(job)) return "approve_instead";
  return "proceed";
}

/**
 * The approval columns a publish-route claim (schedule or publish-now) writes
 * alongside its status change (ruling R10). A post that still reads "pending"
 * when the route lets it go out — held before approval was turned off, or a
 * scheduled row the pre-fix route left submitted-but-unapproved — has its
 * submission cleared in the SAME conditional write: otherwise it would become
 * a scheduled + submitted + unapproved row, which the cron never claims (R6).
 * `approvedAt` stays null (nobody approved it). Anything else is untouched — an
 * owner's approval record is history worth keeping.
 */
export function releaseApprovalHoldData(
  job: ApprovalFacts,
): { submittedForApprovalAt?: null; approvedAt?: null } {
  return deriveApprovalState(job) === "pending"
    ? { submittedForApprovalAt: null, approvedAt: null }
    : {};
}

/** The statuses an owner's approval decision can be applied to. */
export const APPROVAL_DECIDABLE_STATUSES = ["draft", "scheduled"] as const satisfies readonly PostJobStatus[];

/**
 * Can an owner decide this post right now? A held draft — or, the ruling R10
 * backstop, a `scheduled` row still carrying an undecided submission (only
 * the pre-fix publish route produced those; the cron never claims them, so
 * without this they could never be published or cancelled from the UI). A
 * submitted row that is already running or finished has nothing to decide.
 */
export function isAwaitingApprovalDecision(job: ApprovalFacts): boolean {
  return (
    (APPROVAL_DECIDABLE_STATUSES as readonly PostJobStatus[]).includes(job.status) &&
    deriveApprovalState(job) === "pending"
  );
}

/**
 * isAwaitingApprovalDecision as a query: a draft or scheduled
 * row submitted for approval and never approved (cancelled ones are excluded by
 * the status list, which is how deriveApprovalState tells "rejected" apart).
 */
export const AWAITING_APPROVAL: Prisma.PostJobWhereInput = {
  status: { in: [...APPROVAL_DECIDABLE_STATUSES] },
  submittedForApprovalAt: { not: null },
  approvedAt: null,
};

/**
 * The columns that (re)hold a post for approval: back to a `draft`, freshly
 * submitted, any earlier decision cleared. Callers add `scheduledFor`.
 */
export function holdForApprovalData(now: Date): {
  status: "draft";
  submittedForApprovalAt: Date;
  approvedAt: null;
  approvedByUserId: null;
} {
  return { status: "draft", submittedForApprovalAt: now, approvedAt: null, approvedByUserId: null };
}

/**
 * The time a publish-route submission keeps for the owner to honor: the
 * requested (already validated) time if one was sent, else a scheduled job's
 * existing time, else none (approving then publishes immediately).
 */
export function submissionScheduledFor(
  job: { status: PostJobStatus; scheduledFor: Date | null },
  requested: Date | null,
): Date | null {
  if (requested) return requested;
  if (job.status === "scheduled") return job.scheduledFor;
  return null;
}

/**
 * What an edit (`PATCH /api/posts/[id]`) does to the approval state. Only a
 * MEMBER's edit is affected:
 *  - `rehold` — approval on: a scheduled post (approved or not) goes back for
 *    approval, so the cron can't publish text nobody reviewed.
 *  - `restamp` — approval on: a pending post stays pending; its submission
 *    time is refreshed so owners see when it last changed.
 *  - `unapprove` — R111-A: approval off, an owner-approved post whose
 *    published shape this edit changes (`changesPublished`: the caption, a
 *    platform's caption or the time). An approval belongs to the version
 *    approved, so its marks are cleared ({@link UNAPPROVED_DATA}): the post
 *    stays scheduled and publishes on time, and turning approval on later
 *    holds it like any never-approved post (holdMembersScheduledPosts).
 *  - `none` — everything else (owners, plain drafts) edits as before.
 */
export function editApprovalEffect(input: {
  requireApproval: boolean;
  role: Role;
  job: ApprovalFacts;
  changesPublished?: boolean;
}): "none" | "rehold" | "restamp" | "unapprove" {
  if (input.role !== "member") return "none";
  const { job } = input;
  if (!input.requireApproval) {
    return input.changesPublished && job.approvedAt != null ? "unapprove" : "none";
  }
  if (job.status === "scheduled") return "rehold";
  if (isHeldForApproval(job)) return "restamp";
  return "none";
}

/**
 * R112-A: a Feed and Story post is one post, so its approval is one approval.
 * When an edit clears one half's (`unapprove`), the other half's goes too, even
 * where that half's own text did not change (the edit touched only the feed
 * post's own platform captions, which the Story does not take).
 */
export function otherHalfEditEffect(
  thisHalf: ReturnType<typeof editApprovalEffect>,
  otherHalf: ReturnType<typeof editApprovalEffect>,
  other: Pick<ApprovalFacts, "approvedAt">,
): ReturnType<typeof editApprovalEffect> {
  return otherHalf === "none" && thisHalf === "unapprove" && other.approvedAt != null ? "unapprove" : otherHalf;
}

/** R111-A: the approval marks an `unapprove` edit clears; the post reads as never submitted. */
export const UNAPPROVED_DATA = {
  submittedForApprovalAt: null,
  approvedAt: null,
  approvedByUserId: null,
} as const;

/**
 * Has the post changed since the owner opened it? `reviewedUpdatedAt` is the
 * `updatedAt` the owner's view was rendered from; absent means the client
 * didn't send one (nothing to compare). An unparseable value counts as changed
 * — never decide on a version we can't identify.
 */
export function changedSinceReview(
  reviewedUpdatedAt: string | null | undefined,
  currentUpdatedAt: Date | string,
): boolean {
  if (reviewedUpdatedAt == null) return false;
  const reviewed = new Date(reviewedUpdatedAt).getTime();
  if (Number.isNaN(reviewed)) return true;
  return reviewed !== new Date(currentUpdatedAt).getTime();
}

/**
 * The full effect of an owner's decision: the status the post moves to, the
 * approval state it then reads as, and — when approving — whether it keeps
 * its time or publishes immediately (see {@link approvalOutcome}).
 */
export function decideApproval(input: {
  decision: "approve" | "reject";
  scheduledFor: Date | string | null;
  now: Date;
  bufferMs: number;
}): {
  status: "scheduled" | "in_progress" | "cancelled";
  approvalState: "approved" | "rejected";
  outcome: "schedule" | "publish_now" | null;
} {
  if (input.decision === "reject") {
    return { status: "cancelled", approvalState: "rejected", outcome: null };
  }
  const outcome = approvalOutcome(input, input.now, input.bufferMs);
  return {
    status: outcome === "schedule" ? "scheduled" : "in_progress",
    approvalState: "approved",
    outcome,
  };
}

/**
 * What `POST /api/posts/[id]/cancel` writes. Cancelling a PENDING post is the
 * member withdrawing it (owners reject through the approval route), so the
 * submission stamp is cleared in the same write — otherwise
 * {@link deriveApprovalState} would read the cancelled, submitted, unapproved
 * row back as "rejected".
 */
export function cancelData(
  job: ApprovalFacts,
): { status: "cancelled"; submittedForApprovalAt?: null } {
  return deriveApprovalState(job) === "pending"
    ? { status: "cancelled", submittedForApprovalAt: null }
    : { status: "cancelled" };
}

/*
 * R111-A: approval also covers posts already scheduled. The create-time hold
 * and the edit re-hold only catch a post as it is written, so a member's
 * series scheduled before approval was turned on (or an owner's posts, once
 * that owner is made a member) went out unreviewed. The helpers below hold
 * those posts exactly as a new member post is held. They take the database
 * (or a transaction) and the server-side pieces as arguments because this
 * module is also bundled for the browser (lib/queueActions.ts), which must
 * never load the database client.
 */

/**
 * The posts approval now holds: scheduled, never approved, written by one of
 * `memberUserIds`. Drafts (held ones included), posts that went out or were
 * cancelled, and posts an owner approved are left alone.
 */
export function postsToHoldWhere(workspaceId: string, memberUserIds: readonly string[]): Prisma.PostJobWhereInput {
  return { workspaceId, status: "scheduled", approvedAt: null, userId: { in: [...memberUserIds] } };
}

/** What the owners' approval email and the Settings count read off a held post. */
export const HELD_POST_SELECT = {
  id: true,
  userId: true,
  scheduledFor: true,
  storyOfPostJobId: true,
  seriesId: true,
  baseCaption: true,
  perPlatformOverrides: true,
  publishMetadata: true,
  mediaItem: { select: { baseCaption: true, perPlatformOverrides: true } },
  user: { select: { id: true, name: true, email: true } },
} satisfies Prisma.PostJobSelect;

export type HeldPost = Prisma.PostJobGetPayload<{ select: typeof HELD_POST_SELECT }>;

type HoldDb = {
  workspaceMember: Pick<Prisma.TransactionClient["workspaceMember"], "findMany">;
  postJob: Pick<Prisma.TransactionClient["postJob"], "updateMany" | "findMany">;
};

/**
 * Holds the workspace's scheduled, unapproved posts written by people who are
 * members now: every member, or only `userIds` among them (a person just made
 * a member). One conditional write, so a post the scanner claimed meanwhile is
 * not touched. Returns the posts it held, earliest first.
 */
export async function holdMembersScheduledPosts(
  db: HoldDb,
  input: { workspaceId: string; userIds?: readonly string[]; now: Date },
): Promise<HeldPost[]> {
  const { workspaceId, now } = input;
  const members = await db.workspaceMember.findMany({
    where: { workspaceId, role: "member", ...(input.userIds ? { userId: { in: [...input.userIds] } } : {}) },
    select: { userId: true },
  });
  const memberUserIds = members.map((member) => member.userId);
  if (memberUserIds.length === 0) return [];
  const qualifying = await db.postJob.findMany({
    where: postsToHoldWhere(workspaceId, memberUserIds),
    select: { id: true, storyOfPostJobId: true },
  });
  if (qualifying.length === 0) return [];
  // R112-A: a Feed and Story post is one post (the Story names its feed post
  // in storyOfPostJobId). When either half qualifies, both are held with the
  // same marks, so a Story the owner approved never publishes alone while its
  // feed post waits; a half that already went out or was cancelled is left alone.
  const pairs = pairHalvesWhere(qualifying);
  const { count } = await db.postJob.updateMany({
    where: {
      workspaceId,
      OR: [
        { ...postsToHoldWhere(workspaceId, memberUserIds), id: { in: qualifying.map((row) => row.id) } },
        { status: "scheduled", OR: pairs },
      ],
    },
    data: holdForApprovalData(now),
  });
  if (count === 0) return [];
  return db.postJob.findMany({
    where: {
      workspaceId,
      status: "draft",
      submittedForApprovalAt: now,
      approvedAt: null,
      OR: [{ userId: { in: memberUserIds } }, ...pairs],
    },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    select: HELD_POST_SELECT,
  });
}

/**
 * R112-A: both halves of the pairs these posts belong to: each pair's feed post
 * (the post itself, or the one its Story names) and every Story naming it.
 */
function pairHalvesWhere(rows: ReadonlyArray<{ id: string; storyOfPostJobId: string | null }>): Prisma.PostJobWhereInput[] {
  const feedIds = [...new Set(rows.map((row) => row.storyOfPostJobId ?? row.id))];
  return [{ id: { in: feedIds } }, { storyOfPostJobId: { in: feedIds } }];
}

/** How many posts the Queue shows for these: a Feed and Story post is one card. */
export function heldPostCount(held: ReadonlyArray<{ id: string; storyOfPostJobId: string | null }>): number {
  const ids = new Set(held.map((post) => post.id));
  return held.filter((post) => !post.storyOfPostJobId || !ids.has(post.storyOfPostJobId)).length;
}

/**
 * Tells the owners, as a new submission does: one request per member whose
 * posts were held, so each owner gets at most one email per member for the
 * whole batch (and notifyOwnersOfApprovalRequest's 10-minute window still
 * applies). It describes that member's earliest held post, with its series
 * and its Story when those were held too; the email says more may be waiting
 * and links to the Queue, which lists them all.
 */
export async function notifyOwnersOfHeldPosts(
  deps: {
    notify: typeof notifyOwnersOfApprovalRequest;
    resolvePlatformCaptions: typeof resolvePlatformCaptions;
  },
  input: { workspaceId: string; workspaceName: string; held: readonly HeldPost[] },
): Promise<void> {
  const bySubmitter = new Map<string, HeldPost[]>();
  for (const post of input.held) {
    bySubmitter.set(post.userId, [...(bySubmitter.get(post.userId) ?? []), post]);
  }
  for (const posts of bySubmitter.values()) {
    const ids = new Set(posts.map((post) => post.id));
    const cards = posts.filter((post) => !post.storyOfPostJobId || !ids.has(post.storyOfPostJobId));
    const first = cards[0] ?? posts[0];
    const story = posts.find((post) => post.storyOfPostJobId === first.id);
    const series = first.seriesId ? cards.filter((post) => post.seriesId === first.seriesId) : [];
    const times = series.map((post) => post.scheduledFor).filter((time): time is Date => time !== null);
    await deps.notify({
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      submitter: first.user,
      held: { feedPostJobId: first.storyOfPostJobId ?? first.id, ...(first.seriesId ? { seriesId: first.seriesId } : {}) },
      // The caption the publisher reads: the post's own, else its file's.
      caption: first.baseCaption ?? first.mediaItem?.baseCaption ?? "",
      platformCaptions: withStoryCaptions(
        deps.resolvePlatformCaptions(first, first.mediaItem),
        storyPlatformsOf(first.publishMetadata),
      ),
      ...(story ? { alsoAsStory: storyPlatformsOf(story.publishMetadata) as Platform[] } : {}),
      ...(times.length > 1 ? { series: { count: times.length, first: times[0], last: times[times.length - 1] } } : {}),
    });
  }
}

/**
 * Client review link: what withdraws a client's approval. A change to what a
 * scheduled post will publish clears it, so the review page asks the client
 * again (the Queue's edit, and a footer change in Settings).
 */
export const CLIENT_APPROVAL_WITHDRAWN = { clientApprovedAt: null } as const;

/** The posts a client approval can be withdrawn from: scheduled ones the client approved. */
export const CLIENT_APPROVED_SCHEDULED: Prisma.PostJobWhereInput = {
  status: "scheduled",
  clientApprovedAt: { not: null },
};

/**
 * Does the client's review card show this post's caption with the footer?
 * The card's own rule (server/reviewLink.ts): its platforms are the chosen
 * ones, else the connected ones (only those that take text alone for a post
 * without a file), and a post whose every platform is a Story shows "Story,
 * no caption" instead of a caption.
 */
export function reviewCardShowsFooter(
  row: { publishMetadata: unknown; mediaItemId: string | null },
  connected: readonly Platform[],
): boolean {
  const targets =
    chosenPlatforms(row.publishMetadata) ??
    (row.mediaItemId === null ? connected.filter(platformAcceptsTextOnly) : [...connected]);
  const stories: Platform[] = storyPlatformsOf(row.publishMetadata).filter((platform) => targets.includes(platform));
  return storyOnlyCaptionNote(targets, stories) === null;
}

type WithdrawDb = {
  postJob: Pick<Prisma.TransactionClient["postJob"], "findMany" | "updateMany">;
  socialConnection: Pick<Prisma.TransactionClient["socialConnection"], "findMany">;
};

/**
 * A footer change: withdraws the client's approval of the workspace's
 * scheduled posts whose review card shows the footer (reviewCardShowsFooter),
 * with the Queue edit's withdrawal. A Story-only post keeps its approval: its
 * card shows no caption, so nothing the client approved changed. The
 * connections are read only for a post that chose no platforms. Returns how
 * many approvals were withdrawn.
 */
export async function withdrawClientApprovalsShowingFooter(db: WithdrawDb, workspaceId: string): Promise<number> {
  const approved = await db.postJob.findMany({
    where: { workspaceId, ...CLIENT_APPROVED_SCHEDULED },
    select: { id: true, publishMetadata: true, mediaItemId: true },
  });
  if (approved.length === 0) return 0;
  let connected: Platform[] = [];
  if (approved.some((row) => chosenPlatforms(row.publishMetadata) === null)) {
    const connections = await db.socialConnection.findMany({ where: { workspaceId }, select: { platform: true } });
    const present = new Set(connections.map((connection) => connection.platform));
    connected = PLATFORM_ORDER.filter((platform) => present.has(platform));
  }
  const ids = approved.filter((row) => reviewCardShowsFooter(row, connected)).map((row) => row.id);
  if (ids.length === 0) return 0;
  const { count } = await db.postJob.updateMany({
    where: { id: { in: ids }, workspaceId, ...CLIENT_APPROVED_SCHEDULED },
    data: CLIENT_APPROVAL_WITHDRAWN,
  });
  return count;
}

/**
 * Does this footer change what every caption publishes with? The publisher
 * adds the footer (website after its Website line, then the hashtags) to every
 * caption, and the review page shows the caption with it, so a footer that
 * reads differently changes the text of every scheduled post. Compared as it
 * is built, plain (the review card's caption) and for each platform (its own
 * text, where the tracking tags tag the website), so a value saved as itself,
 * a Website line without a website, or tracking tags with no website to tag
 * change nothing.
 */
export function footerChangesPublishedText(before: CaptionFooterUser, after: CaptionFooterUser): boolean {
  return [undefined, ...PLATFORM_ORDER].some(
    (platform) => buildCaptionWithFooter("", before, platform) !== buildCaptionWithFooter("", after, platform),
  );
}

/**
 * Red team follow-up 2026-12-24: the descriptions (alt text) that publish with a
 * post's photos, in the post's order, for the approver. A photo without one, and
 * a video, have no line.
 */
export function altTextDetails(
  files: ReadonlyArray<{ mimeType: string; altText?: string | null }>,
): PublishDetail[] {
  return files.flatMap((file, index) => {
    const text = altTextOf(file, ALT_TEXT_MAX);
    return text ? [{ label: files.length > 1 ? `Photo ${index + 1} description` : "Photo description", text }] : [];
  });
}
