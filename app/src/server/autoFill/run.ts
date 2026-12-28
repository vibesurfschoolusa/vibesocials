import { NonRetriableError } from "inngest";

import { checkWorkspaceAiQuota } from "@/lib/aiGuards";
import {
  PICTURE_POST_PLATFORMS,
  fillNowPeriod,
  freeAutoFillTimes,
  isUsableTimeZone,
  weekToFill,
  zonedWallTimeToUtc,
} from "@/lib/autoFill";
import { billingFieldsSelect, type BillingFields } from "@/lib/billing";
import { cleanBrandVoiceExamples } from "@/lib/brandVoice";
import { cleanAvoidCaptions } from "@/lib/captionVariety";
import { prisma } from "@/lib/db";
import { resolveLlmConfig } from "@/lib/llm";
import { logger } from "@/lib/logger";
import { planIncludes } from "@/lib/planFeatures";
import { SLOT_TAKEN_WITHIN_MS, readPostingSlots } from "@/lib/postingSlots";
import { instagramShapeOf } from "@/lib/instagramShape";
import { isWorkspaceOwner } from "@/lib/workspace";
import { withOperatorOwnership, workspaceBlock } from "@/lib/workspaceStatus";
import { youtubePrivacyFromWorkspace } from "@/lib/youtubePrivacy";
import { readRecentCaptions, writeCaption, type CaptionMedia } from "@/server/ai/captionWriter";
import { storedPhotoSize } from "@/server/platforms/instagramPhoto";

import { aiCallsLeft } from "./aiCallsLeft";
import { bookAutoFillPosts, platformsForFile, usableAutoFillPlatforms, type BookItem } from "./book";
import { PICK_MAX_CALLS, PickRefusedError, pickBestFiles, type PickCandidate } from "./pick";
import { POOL_FILE_SELECT, loadAutoFillPool, loadFirstFrames, toPoolFile, type PoolFile } from "./pool";
import { buildPosts, uploadsOf } from "./sets";

/**
 * One workspace's auto-fill run, step by step (the Inngest functions in
 * server/jobs/inngest-functions.ts call these, one step each). Every function
 * takes and returns only ids, times, captions and counts, because step
 * outputs are stored by Inngest: frames and file addresses are read inside.
 */

export const AUTO_FILL_RUN_EVENT = "autofill/run.requested";

export type AutoFillRunEventData =
  | { workspaceId: string; kind: "week"; weekKey: string }
  | { workspaceId: string; kind: "now"; requestedAt: string };

/** Thursday to Sunday, one try a day. */
const MAX_WEEK_ATTEMPTS = 4;
/** A run still "started" this long after its last write died without its failure handler. */
const STALE_RUN_MS = 6 * 60 * 60 * 1000;
/** For each model asked. Two models and two tries are four minutes at worst, within the step's five. */
const CAPTION_TIMEOUT_MS = 60_000;
const CAPTION_TRIES = 2;
/** A photo whose size isn't read by then goes out alone; the pick must not wait on it. */
const PHOTO_SIZE_TIMEOUT_MS = 5_000;
/** Far more posts than one period's posting times can hold; only bounds the read. */
const MAX_TAKEN_TIMES = 500;

type Period = { start: Date; end: Date };

/**
 * One post the pick chose. `morePhotoIds` is there only for a post with several
 * photos: a run that picked before photo sets existed has none, and still books.
 */
export type ChosenPost = { id: string; morePhotoIds?: string[]; mayShowChild: boolean };

export async function collectAutoFillDue(
  now: Date,
): Promise<{ workspaceId: string; weekKey: string; attempt: number }[]> {
  const workspaces = await prisma.workspace.findMany({
    where: { autoFillEnabledAt: { not: null } },
    select: { id: true, autoFillTimeZone: true },
  });
  const weeks = workspaces.flatMap((workspace) => {
    if (!isUsableTimeZone(workspace.autoFillTimeZone)) return [];
    const week = weekToFill(now, workspace.autoFillTimeZone);
    return week ? [{ workspaceId: workspace.id, weekKey: week.weekKey }] : [];
  });
  if (weeks.length === 0) return [];

  const runs = await prisma.autoFillRun.findMany({
    where: {
      workspaceId: { in: weeks.map((week) => week.workspaceId) },
      weekKey: { in: [...new Set(weeks.map((week) => week.weekKey))] },
    },
    select: { workspaceId: true, weekKey: true, status: true, attempts: true, updatedAt: true },
  });
  const runOf = new Map(runs.map((run) => [`${run.workspaceId} ${run.weekKey}`, run]));
  return weeks.flatMap((week) => {
    const run = runOf.get(`${week.workspaceId} ${week.weekKey}`);
    if (!run) return [{ ...week, attempt: 1 }];
    const again =
      run.status === "failed" ||
      (run.status === "started" && run.updatedAt.getTime() < now.getTime() - STALE_RUN_MS);
    return again && run.attempts < MAX_WEEK_ATTEMPTS ? [{ ...week, attempt: run.attempts + 1 }] : [];
  });
}

export type PreparedAutoFillRun =
  | { outcome: "skip"; reason: "off" | "owner_gone" | "paused" | "plan" | "done" | "no_times" }
  /**
   * R17: the run is done and only its email is left (no file came in, no
   * ticked platform works, or no free time but something to say). With
   * `noFreeTimes` the email says the run found no free posting time.
   */
  | { outcome: "finished"; runId: string; noFreeTimes: boolean }
  | {
      outcome: "ready";
      runId: string;
      times: string[];
      /** Empty only with `picturePosts`: then there is nothing to pick, caption or book. */
      candidates: { id: string; kind: "photo" | "video" }[];
      /**
       * The app may make pictures for the times the photos leave empty. Absent
       * otherwise, and in a run prepared before picture posts existed.
       */
      picturePosts?: true;
    };

export async function prepareAutoFillRun(data: AutoFillRunEventData, now: Date): Promise<PreparedAutoFillRun> {
  const { workspaceId } = data;
  const row = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      autoFillEnabledAt: true,
      autoFillUserId: true,
      autoFillTimeZone: true,
      autoFillPlatforms: true,
      autoFillPicturePosts: true,
      postingSlots: true,
      pausedAt: true,
      pausedReason: true,
      ...billingFieldsSelect(),
    },
  });
  const timeZone = row?.autoFillTimeZone;
  if (!row?.autoFillEnabledAt || !isUsableTimeZone(timeZone)) return { outcome: "skip", reason: "off" };
  // The posts are created as this person, so auto-fill stops when they stop being an owner.
  if (!row.autoFillUserId || !(await isWorkspaceOwner(row.autoFillUserId, workspaceId))) {
    return { outcome: "skip", reason: "owner_gone" };
  }
  // R93-F: billed by hand (an operator among the owners) is never ended.
  const workspace = await withOperatorOwnership(workspaceId, row, now);
  if (workspaceBlock(workspace, now)) return { outcome: "skip", reason: "paused" };
  if (!planIncludes(workspace, "autoFill", process.env, now)) return { outcome: "skip", reason: "plan" };

  const period =
    data.kind === "week" ? weekPeriod(data.weekKey, timeZone) : fillNowPeriod(new Date(data.requestedAt));
  const runId =
    data.kind === "week"
      ? await openWeekRun(workspaceId, data.weekKey, period, now)
      : await openNowRun(workspaceId, new Date(data.requestedAt), period);
  if (!runId) return { outcome: "skip", reason: "done" };

  const times = await freeTimes(workspaceId, row.postingSlots, period, timeZone, now);
  if (times.length === 0) {
    const held = await finishRun(runId, { filesConsidered: 0, leftOutForChildren: 0, times: 0 });
    // R17: Fill now was promised an email. Posts an earlier try booked (it took
    // every time, then failed) are announced once. A week the owner filled
    // themselves stays silent.
    if (data.kind === "now" || (held > 0 && !(await wasEmailed(runId)))) {
      return { outcome: "finished", runId, noFreeTimes: true };
    }
    return { outcome: "skip", reason: "no_times" };
  }

  const usable = await usableAutoFillPlatforms(workspaceId, row.autoFillPlatforms);
  // With no usable platform every file would be left out, and the email would
  // say none could be used instead of naming the platform problem.
  const pool = await loadAutoFillPool(
    workspaceId,
    now,
    usable.size === 0 ? undefined : (file) => platformsForFile(row.autoFillPlatforms, usable, file).length > 0,
  );
  const picturePosts = row.autoFillPicturePosts && PICTURE_POST_PLATFORMS.some((platform) => usable.has(platform));
  // R9: no step after this one writes the counts, and the email reads them.
  if (pool.length === 0 && !picturePosts) {
    await finishRun(runId, { filesConsidered: 0, leftOutForChildren: 0, times: times.length });
    return { outcome: "finished", runId, noFreeTimes: false };
  }
  // R17: with no working connection on a ticked platform nothing could be
  // booked, so the AI is not asked to rank or caption; the email says why.
  if (usable.size === 0) {
    await finishRun(runId, { filesConsidered: pool.length, leftOutForChildren: 0, times: times.length });
    return { outcome: "finished", runId, noFreeTimes: false };
  }
  return {
    outcome: "ready",
    runId,
    times: times.map((time) => time.toISOString()),
    candidates: pool.map((file) => ({ id: file.id, kind: file.kind })),
    ...(picturePosts ? { picturePosts } : {}),
  };
}

async function wasEmailed(runId: string): Promise<boolean> {
  const run = await prisma.autoFillRun.findUnique({ where: { id: runId }, select: { emailedAt: true } });
  return Boolean(run?.emailedAt);
}

/**
 * The week the event names, Monday 00:00 to the next Monday 00:00 in the zone,
 * rather than today's weekToFill: a run that starts late still fills the week
 * it was sent for.
 */
function weekPeriod(weekKey: string, timeZone: string): Period {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(weekKey);
  if (!match) throw new NonRetriableError("The auto-fill event names no week.");
  const monday = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const next = new Date(Date.UTC(monday.year, monday.month - 1, monday.day + 7));
  return {
    start: zonedWallTimeToUtc({ ...monday, hour: 0, minute: 0 }, timeZone),
    end: zonedWallTimeToUtc(
      { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0, minute: 0 },
      timeZone,
    ),
  };
}

/** The week's run row, or null when the week is done. */
async function openWeekRun(workspaceId: string, weekKey: string, period: Period, now: Date): Promise<string | null> {
  const where = { workspaceId_weekKey: { workspaceId, weekKey } };
  const existing = await prisma.autoFillRun.findUnique({ where, select: { status: true, updatedAt: true } });
  if (existing?.status === "done") return null;
  // A retried prepare meets the row its own attempt started minutes ago.
  // Counting it again would use up the four days' tries early, and with them
  // the Sunday could-not-fill email.
  const sameAttempt =
    existing?.status === "started" && existing.updatedAt.getTime() >= now.getTime() - STALE_RUN_MS;
  const run = await prisma.autoFillRun.upsert({
    where,
    create: { workspaceId, kind: "week", weekKey, periodStart: period.start, periodEnd: period.end },
    update: {
      periodStart: period.start,
      periodEnd: period.end,
      ...(sameAttempt ? {} : { status: "started", attempts: { increment: 1 } }),
    },
    select: { id: true },
  });
  return run.id;
}

/** R10: the newest Fill now run made at or after the request, so a retried prepare finds its own. */
function findNowRun(workspaceId: string, requestedAt: Date) {
  return prisma.autoFillRun.findFirst({
    where: { workspaceId, kind: "now", createdAt: { gte: requestedAt } },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });
}

/** The Fill now run's row, or null when a run made since the request already filled these days. */
async function openNowRun(workspaceId: string, requestedAt: Date, period: Period): Promise<string | null> {
  const existing = await findNowRun(workspaceId, requestedAt);
  if (existing?.status === "done") return null;
  if (existing) return existing.id;
  const run = await prisma.autoFillRun.create({
    data: { workspaceId, kind: "now", periodStart: period.start, periodEnd: period.end },
    select: { id: true },
  });
  return run.id;
}

/**
 * The posting times in the period no post holds. Taken as the scheduled-times
 * route takes them (scheduled posts, and drafts that keep a time), so Fill now
 * and the weekly run never book a time a post already has.
 */
async function freeTimes(
  workspaceId: string,
  postingSlots: unknown,
  period: Period,
  timeZone: string,
  now: Date,
): Promise<Date[]> {
  const slots = readPostingSlots(postingSlots);
  if (slots.length === 0) return [];
  return freeAutoFillTimes(slots, await takenTimes(workspaceId, period), period, timeZone, now);
}

/** The times the workspace's waiting posts hold in the period. */
export async function takenTimes(workspaceId: string, period: Period): Promise<Date[]> {
  const taken = await prisma.postJob.findMany({
    where: {
      workspaceId,
      status: { in: ["scheduled", "draft"] },
      // A post just outside the period still holds a time just inside it.
      scheduledFor: {
        gte: new Date(period.start.getTime() - SLOT_TAKEN_WITHIN_MS),
        lt: new Date(period.end.getTime() + SLOT_TAKEN_WITHIN_MS),
      },
    },
    orderBy: { scheduledFor: "asc" },
    take: MAX_TAKEN_TIMES,
    select: { scheduledFor: true },
  });
  return taken.flatMap((row) => (row.scheduledFor ? [row.scheduledFor] : []));
}

/** The times no post in `taken` holds. */
export function stillFree(times: readonly string[], taken: readonly Date[]): string[] {
  return times.filter(
    (time) => !taken.some((held) => Math.abs(held.getTime() - Date.parse(time)) <= SLOT_TAKEN_WITHIN_MS),
  );
}

/** Gone only with its workspace, so no retry brings it back. */
export async function loadRun(runId: string) {
  const run = await prisma.autoFillRun.findUnique({
    where: { id: runId },
    select: { id: true, workspaceId: true, periodStart: true, periodEnd: true, createdAt: true, postsBooked: true },
  });
  if (!run) throw new NonRetriableError("The auto-fill run no longer exists.");
  return run;
}

/**
 * Red team follow-up 2026-12-24: a file the AI can't read was tried on every
 * run and nobody was told. Marked as the owner's own "leave out" is, so Media
 * shows it with Undo. The mark is the run's own creation time, which is how
 * the run's email counts its files (countUnreadable, autoFillEmail.ts). A mark
 * that fails is only logged: the next run finds the file again.
 */
async function leaveOutUnreadable(ids: string[], workspaceId: string, runCreatedAt: Date): Promise<void> {
  if (ids.length === 0) return;
  try {
    await prisma.mediaItem.updateMany({
      where: { id: { in: ids }, workspaceId, autoFillSkippedAt: null },
      data: { autoFillSkippedAt: runCreatedAt },
    });
  } catch (error) {
    logger.warn("[auto-fill] Couldn't mark the files the AI can't read", { workspaceId, files: ids.length, error });
  }
}

/**
 * The Instagram shape of each photo that could share a post there, by file id.
 * Reads nothing for a photo alone in its shoot or not going to Instagram.
 */
async function instagramShapes(
  ranked: readonly PoolFile[],
  shoots: ReadonlyMap<string, string>,
  goesToInstagram: (file: PoolFile) => boolean,
): Promise<Map<string, number | null>> {
  const inShoot = new Map<string, number>();
  for (const { id } of ranked) {
    const shoot = shoots.get(id);
    if (shoot !== undefined) inShoot.set(shoot, (inShoot.get(shoot) ?? 0) + 1);
  }
  const sharing = ranked.filter(
    (file) => file.kind === "photo" && (inShoot.get(shoots.get(file.id) ?? "") ?? 0) > 1 && goesToInstagram(file),
  );
  return new Map(
    await Promise.all(
      sharing.map(async (file) => {
        const size = await storedPhotoSize(file.storageLocation, PHOTO_SIZE_TIMEOUT_MS);
        return [file.id, size && instagramShapeOf(size.width, size.height)] as const;
      }),
    ),
  );
}

export async function pickForRun(runId: string): Promise<{
  chosen: ChosenPost[];
  leftOutForChildren: number;
  considered: number;
}> {
  const { workspaceId, periodStart, periodEnd, createdAt } = await loadRun(runId);
  const llm = resolveLlmConfig();
  if (!llm) throw new NonRetriableError("No AI provider is set up, so the files can't be ranked.");
  const quota = await checkWorkspaceAiQuota(workspaceId);
  // A budget store that didn't answer may answer on a retry; a spent budget
  // only tomorrow, when the daily check tries the week again.
  if (quota.unavailable) throw new Error("Couldn't read the workspace's AI budget.");
  if (!quota.allowed) throw new NonRetriableError("The workspace's AI budget for today is spent.");

  const now = new Date();
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { autoFillIncludeChildren: true, autoFillTimeZone: true, postingSlots: true, autoFillPlatforms: true },
  });
  // Review 2026-12-25: a file no platform takes would use up a posting time
  // (and an AI caption) that the booking then leaves empty.
  const ticked = workspace?.autoFillPlatforms ?? [];
  const usable = await usableAutoFillPlatforms(workspaceId, ticked);
  if (usable.size === 0) {
    // Lost since prepare: as there, the email names the platforms, so the files count as in.
    return { chosen: [], leftOutForChildren: 0, considered: (await loadAutoFillPool(workspaceId, now)).length };
  }
  const pool = await loadAutoFillPool(workspaceId, now, (file) => platformsForFile(ticked, usable, file).length > 0);
  const frames = await loadFirstFrames(
    pool.filter((file) => file.kind === "video").map((file) => file.id),
    workspaceId,
  );
  const candidates: PickCandidate[] = pool.flatMap((file) => {
    if (file.kind === "photo") return [{ id: file.id, imageUrls: [file.storageLocation] }];
    // R18: every stored still, so a child seen only later in the clip is caught.
    // A video stored with an empty frame list has nothing to show the AI.
    const stills = frames.get(file.id) ?? [];
    return stills.length > 0 ? [{ id: file.id, imageUrls: stills }] : [];
  });
  // R13: the email's "nothing came in" counts what the pick is shown (or would
  // be, had a posting time been left), so a video without frames is not "in".
  const none = { chosen: [], leftOutForChildren: 0, considered: candidates.length };
  const timeZone = workspace?.autoFillTimeZone;
  if (!workspace || !isUsableTimeZone(timeZone) || candidates.length === 0) return none;
  // Every pick past the free times would cost a caption and never be booked.
  const times = await freeTimes(workspaceId, workspace.postingSlots, { start: periodStart, end: periodEnd }, timeZone, now);
  if (times.length === 0) return none;

  // Each further call the pick makes counts in the budget the first was counted
  // in above, and leaves one call for each caption this run needs: an owner on
  // the small allowance has 20 a day, and a pick that used them all booked
  // nothing. With too few left for both, the search gets half. A pick that ranks
  // nothing books nothing either, so until then it may use all but one of them.
  const left = await aiCallsLeft(workspaceId);
  const forCaptions = Math.min(times.length, candidates.length, Math.floor(left / 2));
  const picked = await pickBestFiles(
    llm,
    candidates,
    async () => (await checkWorkspaceAiQuota(workspaceId)).allowed,
    Math.min(PICK_MAX_CALLS, 1 + left - forCaptions),
    Math.min(PICK_MAX_CALLS, left),
  ).catch((error: unknown) => {
    // Review 2026-12-25: a retry minutes later refuses the same files, and once
    // the day's calls are used up its error hides this one from the email. The
    // weekly run is tried again the next day anyway.
    throw error instanceof PickRefusedError ? new NonRetriableError(error.message) : error;
  });
  await leaveOutUnreadable(picked.unreadableIds, workspaceId, createdAt);
  const mayShowChild = new Set(picked.mayShowChildIds);
  let leftOutForChildren = 0;
  const poolById = new Map(pool.map((file) => [file.id, file]));
  // Before any grouping, so a photo that may show a child can't come in with a set.
  const ranked = picked.orderedIds.flatMap((id) => {
    if (mayShowChild.has(id) && !workspace.autoFillIncludeChildren) {
      leftOutForChildren += 1;
      return [];
    }
    const file = poolById.get(id);
    return file ? [file] : [];
  });
  const platformsOf = (file: PoolFile) => platformsForFile(ticked, usable, file);
  const shapes = await instagramShapes(ranked, picked.shoots, (file) => platformsOf(file).includes("instagram"));
  const posts = buildPosts({
    ranked,
    shoots: picked.shoots,
    uploads: uploadsOf(pool),
    platformsOf,
    shapeOf: (file) => shapes.get(file.id) ?? null,
    times: times.length,
  });
  const chosen = posts.map(([first, ...more]) => ({
    id: first.id,
    ...(more.length > 0 ? { morePhotoIds: more.map((file) => file.id) } : {}),
    mayShowChild: [first, ...more].some((file) => mayShowChild.has(file.id)),
  }));
  return { chosen, leftOutForChildren, considered: candidates.length };
}

/** R96-L, as the auto-caption route: brand voice examples the prompt shows are the business's own captions. */
function showsVoiceExamples(workspace: BillingFields & { brandVoiceExamples: string | null }): boolean {
  if (!planIncludes(workspace, "brandVoice")) return false;
  const cleaned = cleanBrandVoiceExamples(workspace.brandVoiceExamples);
  return cleaned.ok && Boolean(cleaned.value);
}

export async function captionForRun(
  runId: string,
  mediaItemId: string,
  alreadyWritten: string[],
  morePhotoIds: string[] = [],
): Promise<string | null> {
  const { workspaceId } = await loadRun(runId);
  const llm = resolveLlmConfig();
  if (!llm) return null;
  const [row, first, moreRows] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        name: true,
        companyWebsite: true,
        businessFacts: true,
        brandVoice: true,
        brandVoiceExamples: true,
        ...billingFieldsSelect(),
      },
    }),
    prisma.mediaItem.findFirst({
      where: { id: mediaItemId, workspaceId, deletedAt: null },
      select: { mimeType: true, storageLocation: true },
    }),
    morePhotoIds.length === 0
      ? []
      : prisma.mediaItem.findMany({
          where: { id: { in: morePhotoIds }, workspaceId, deletedAt: null },
          select: { id: true, mimeType: true, storageLocation: true },
        }),
  ]);
  const more = morePhotoIds.flatMap((id) => moreRows.filter((photo) => photo.id === id));
  const files = first ? [first, ...more] : more;
  // Deleted since the pick: the booking would leave it out anyway.
  if (!row || files.length === 0) return null;
  const file = files[0];
  const workspace = await withOperatorOwnership(workspaceId, row);
  const media: CaptionMedia = file.mimeType.startsWith("video/")
    ? { kind: "video", frames: (await loadFirstFrames([mediaItemId], workspaceId)).get(mediaItemId) ?? [] }
    : files.length > 1
      ? { kind: "photos", imageUrls: files.map((photo) => photo.storageLocation) }
      : { kind: "photo", imageUrl: file.storageLocation };
  const recentCaptions = await readRecentCaptions(workspaceId);
  const avoidCaptions = cleanAvoidCaptions(alreadyWritten);
  const hasOwnCaptions = recentCaptions.length > 0 || showsVoiceExamples(workspace);

  for (let attempt = 1; attempt <= CAPTION_TRIES; attempt++) {
    // Each try is one AI call, counted against the same budgets as Create's.
    const quota = await checkWorkspaceAiQuota(workspaceId);
    if (quota.unavailable || !quota.allowed) {
      logger.warn("[auto-fill] No caption: the AI budget is spent or couldn't be read", {
        runId,
        workspaceId,
        mediaItemId,
        unavailable: quota.unavailable === true,
      });
      return null;
    }
    try {
      const result = await writeCaption({
        llm,
        route: "weekly auto-fill (server/autoFill/run.ts)",
        workspace,
        media,
        recentCaptions,
        avoidCaptions,
        hasOwnCaptions,
        timeoutMs: CAPTION_TIMEOUT_MS,
      });
      if (result.ok) return result.caption;
      logger.warn("[auto-fill] A caption was not written", { runId, workspaceId, mediaItemId, attempt, reason: result.reason });
    } catch (error) {
      logger.warn("[auto-fill] A caption was not written", { runId, workspaceId, mediaItemId, attempt, error });
    }
  }
  return null;
}

/** The chosen files as the pool describes them, deleted ones too: the booking skips and logs those. */
async function loadFilesById(ids: string[], workspaceId: string): Promise<Map<string, PoolFile>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.mediaItem.findMany({
    where: { id: { in: ids }, workspaceId },
    select: POOL_FILE_SELECT,
  });
  return new Map(rows.map((row) => [row.id, toPoolFile(row)]));
}

export async function bookForRun(
  runId: string,
  captions: { mediaItemId: string; morePhotoIds?: string[]; caption: string | null }[],
  times: string[],
  counts: { filesConsidered: number; leftOutForChildren: number },
): Promise<{ booked: number; skipped: number; turnedOff?: true }> {
  const { workspaceId, periodStart, periodEnd } = await loadRun(runId);
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { autoFillEnabledAt: true, autoFillPlatforms: true, autoFillUserId: true, youtubePrivacyDefault: true },
  });
  // M3: turned off while the run picked and captioned. The owner asked for no
  // more posts, so none are booked, and the run ends without an email.
  if (workspace && !workspace.autoFillEnabledAt) {
    const held = await finishRun(runId, { ...counts, times: times.length });
    return { booked: held, skipped: 0, turnedOff: true };
  }
  if (!workspace?.autoFillUserId) throw new NonRetriableError("Auto-fill has no owner to post as.");

  // Minutes passed since prepare read the times: one a person has scheduled a
  // post at since is theirs. The posts an earlier try of this step booked hold
  // theirs too, so what is left goes at the times after them.
  const [taken, bookedBefore] = await Promise.all([
    takenTimes(workspaceId, { start: periodStart, end: periodEnd }),
    prisma.postJob.findMany({
      where: { workspaceId, autoFillRunId: runId },
      select: { status: true, mediaItemId: true, media: { select: { mediaItemId: true } } },
    }),
  ]);
  const free = stillFree(times, taken);
  const bookedFiles = new Set(bookedBefore.flatMap((job) => [job.mediaItemId, ...job.media.map((row) => row.mediaItemId)]));

  // A post without a caption is left out, and the posts after it move up to the earlier times.
  const captioned = captions
    .flatMap((entry) =>
      entry.caption ? [{ ids: [entry.mediaItemId, ...(entry.morePhotoIds ?? [])], caption: entry.caption }] : [],
    )
    .filter((entry) => !entry.ids.some((id) => bookedFiles.has(id)))
    .slice(0, free.length);
  const [usable, files] = await Promise.all([
    usableAutoFillPlatforms(workspaceId, workspace.autoFillPlatforms),
    loadFilesById(
      captioned.flatMap((entry) => entry.ids),
      workspaceId,
    ),
  ]);
  const items: BookItem[] = captioned.flatMap((entry, index) => {
    const found = entry.ids.flatMap((id) => files.get(id) ?? []);
    return found.length > 0 ? [{ files: found, caption: entry.caption, at: new Date(free[index]) }] : [];
  });

  const { skipped } = await bookAutoFillPosts({
    runId,
    workspaceId,
    userId: workspace.autoFillUserId,
    items,
    ticked: workspace.autoFillPlatforms,
    usable,
    youtubePrivacy: youtubePrivacyFromWorkspace(workspace.youtubePrivacyDefault),
  });
  // A time someone else took is not one this run left empty.
  const held = bookedBefore.filter((job) => job.status !== "cancelled").length;
  const booked = await finishRun(runId, { ...counts, times: held + free.length });
  return { booked, skipped };
}

/**
 * Marks the run done with its counts and returns how many posts it holds.
 * R8: counted from the rows, not from the booking's own tally, which misses
 * the files an earlier try of a retried step booked; a post the owner has
 * cancelled since is not counted.
 */
export async function finishRun(
  runId: string,
  counts: { filesConsidered: number; leftOutForChildren: number; times: number },
): Promise<number> {
  const { workspaceId } = await loadRun(runId);
  const postsBooked = await prisma.postJob.count({
    where: { workspaceId, autoFillRunId: runId, status: { not: "cancelled" } },
  });
  await prisma.autoFillRun.update({
    where: { id: runId },
    data: {
      status: "done",
      postsBooked,
      emptyTimes: Math.max(0, counts.times - postsBooked),
      filesConsidered: counts.filesConsidered,
      leftOutForChildren: counts.leftOutForChildren,
    },
  });
  return postsBooked;
}

function isSundayIn(now: Date, timeZone: string | null | undefined): boolean {
  if (!isUsableTimeZone(timeZone)) return false;
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(now) === "Sun";
}

/**
 * For the run's failure handler. A week's could-not-fill email goes only after
 * its Sunday try, the last one: before it, tomorrow's check tries again.
 * Nothing tries a Fill now again and its owner was told an email would come,
 * so its goes at once (red team follow-up 2026-12-24).
 */
export async function markRunFailed(
  data: AutoFillRunEventData,
  now: Date,
): Promise<{ sendCouldNotFill: boolean; runId: string | null }> {
  const { workspaceId } = data;
  const run =
    data.kind === "week"
      ? await prisma.autoFillRun.findUnique({
          where: { workspaceId_weekKey: { workspaceId, weekKey: data.weekKey } },
          select: { id: true },
        })
      : await findNowRun(workspaceId, new Date(data.requestedAt));
  if (!run) return { sendCouldNotFill: false, runId: null };

  // A done run failed only at its email: it booked its posts, so it stays done
  // and no email says the week couldn't be filled.
  const marked = await prisma.autoFillRun.updateMany({
    where: { id: run.id, workspaceId, status: { not: "done" } },
    data: { status: "failed" },
  });
  if (marked.count === 0) return { sendCouldNotFill: false, runId: run.id };
  if (data.kind === "now") return { sendCouldNotFill: true, runId: run.id };
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { autoFillTimeZone: true },
  });
  return { sendCouldNotFill: isSundayIn(now, workspace?.autoFillTimeZone), runId: run.id };
}
