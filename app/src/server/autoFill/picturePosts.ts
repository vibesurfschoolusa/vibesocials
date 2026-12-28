import type { Platform } from "@prisma/client";
import { put } from "@vercel/blob";
import { NonRetriableError } from "inngest";

import { PICTURE_POST_PLATFORMS } from "@/lib/autoFill";
import { generateBlobKey } from "@/lib/blobKey";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { isWorkspaceOwner } from "@/lib/workspace";
import { writePicturePosts } from "@/server/ai/picturePostWriter";
import { createPostJobOnly } from "@/server/jobs/posting";
import { readBusinessName } from "@/server/businessName";
import { drawPicture, loadPictureStyle } from "@/server/pictures/picturePost";
import { serviceStorageRefusal } from "@/server/usage/storageCeiling";
import { checkDailyPostLimit, checkStorageLimit } from "@/server/usage/workspaceUsage";

import { platformsForFiles, usableAutoFillPlatforms } from "./book";
import { finishRun, loadRun, stillFree, takenTimes } from "./run";

/**
 * Weekly auto-fill's "When photos run out": pictures the app makes for posting
 * times the photos left empty, at most two in any seven days. The step may run
 * again at any point (a retry, the next day's try), so what it has booked is
 * always read from the posts themselves.
 */

const MAX_IN_SEVEN_DAYS = 2;
const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
/** The same posting time a week later is an hour less away when the clocks change. */
const SEVEN_DAYS_MS = WEEK_MS - 2 * HOUR_MS;
/** Far more pictures than three weeks can hold; only bounds the read. */
const MAX_HELD = 500;

/** Why no picture was made. The email words some of them (autoFillEmail.ts). */
export type NoPictureReason =
  | "off"
  | "switched_off"
  | "owner_gone"
  | "no_platform"
  | "no_time"
  | "storage_full"
  | "daily_limit"
  | "no_source"
  | "nothing_to_say"
  | "language"
  | "failed";

type Run = Awaited<ReturnType<typeof loadRun>>;

/**
 * The one or two free times that make no three pictures in seven days with the
 * ones held, and lie furthest from each other and from those. Two when two fit.
 */
export function pictureTimes(free: readonly Date[], held: readonly Date[]): Date[] {
  const others = held.map((date) => ({ at: date.getTime(), chosen: false }));
  /** The smallest gap a choice leaves, or null when it breaks the rule. */
  const gapOf = (choice: readonly Date[]): number | null => {
    const all = [...others, ...choice.map((date) => ({ at: date.getTime(), chosen: true }))].sort((a, b) => a.at - b.at);
    let gap = Infinity;
    for (let i = 1; i < all.length; i++) {
      if (all[i].chosen || all[i - 1].chosen) gap = Math.min(gap, all[i].at - all[i - 1].at);
      const together = all.slice(Math.max(0, i - MAX_IN_SEVEN_DAYS), i + 1);
      const tooMany = together.length > MAX_IN_SEVEN_DAYS && all[i].at - together[0].at < SEVEN_DAYS_MS;
      if (tooMany && together.some((entry) => entry.chosen)) return null;
    }
    return gap;
  };
  const best = (choices: Date[][]): Date[] | null => {
    let found: { choice: Date[]; gap: number } | null = null;
    for (const choice of choices) {
      const gap = gapOf(choice);
      if (gap !== null && (!found || gap > found.gap)) found = { choice, gap };
    }
    return found?.choice ?? null;
  };
  const pairs = free.flatMap((first, index) => free.slice(index + 1).map((second) => [first, second]));
  return best(pairs) ?? best(free.map((time) => [time])) ?? [];
}

/** The free times a picture may take now: posts made since, this step's own included, are read again. */
async function openTimes(run: Run, times: readonly string[]): Promise<Date[]> {
  const { workspaceId, periodStart, periodEnd } = run;
  const [taken, pictures] = await Promise.all([
    takenTimes(workspaceId, { start: periodStart, end: periodEnd }),
    prisma.postJob.findMany({
      where: {
        workspaceId,
        status: { not: "cancelled" },
        mediaItem: { pictureWords: { not: null } },
        scheduledFor: { gte: new Date(periodStart.getTime() - WEEK_MS), lt: new Date(periodEnd.getTime() + WEEK_MS) },
      },
      take: MAX_HELD,
      select: { scheduledFor: true },
    }),
  ]);
  const held = pictures.flatMap((post) => (post.scheduledFor ? [post.scheduledFor] : []));
  // The two hours above would let a third in between a week's first and last hour.
  const inRun = held.filter((at) => at >= periodStart && at < periodEnd).length;
  const free = stillFree(times, taken).map((time) => new Date(time));
  return pictureTimes(free, held).slice(0, Math.max(0, MAX_IN_SEVEN_DAYS - inRun));
}

type Setup = {
  userId: string;
  ticked: Platform[];
  usable: Set<Platform>;
  look: { name: string | null; logoUrl: string | null; brandColor: string | null };
};

/** What the owner has set now, or why no picture may be made. */
async function readSetup(workspaceId: string): Promise<Setup | { stop: NoPictureReason }> {
  const row = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      name: true,
      logoUrl: true,
      brandColor: true,
      autoFillEnabledAt: true,
      autoFillPicturePosts: true,
      autoFillUserId: true,
      autoFillPlatforms: true,
    },
  });
  if (!row?.autoFillEnabledAt) return { stop: "off" };
  if (!row.autoFillPicturePosts) return { stop: "switched_off" };
  if (!row.autoFillUserId || !(await isWorkspaceOwner(row.autoFillUserId, workspaceId))) return { stop: "owner_gone" };
  const ticked = row.autoFillPlatforms.filter((platform) => PICTURE_POST_PLATFORMS.includes(platform));
  const usable = await usableAutoFillPlatforms(workspaceId, ticked);
  if (usable.size === 0) return { stop: "no_platform" };
  const { logoUrl, brandColor } = row;
  const name = await readBusinessName({ id: workspaceId, name: row.name });
  return { userId: row.autoFillUserId, ticked, usable, look: { name, logoUrl, brandColor } };
}

/** Writes, draws and books. Returns why it stopped early, if it did; throws for what may work on another try. */
async function bookPictures(run: Run, times: readonly string[]): Promise<NoPictureReason | undefined> {
  const { id: runId, workspaceId } = run;
  const setup = await readSetup(workspaceId);
  if ("stop" in setup) return setup.stop;
  const wanted = (await openTimes(run, times)).length;
  if (wanted === 0) return "no_time";
  if ((await checkStorageLimit(workspaceId)) || (await serviceStorageRefusal(workspaceId, "signed-in"))) {
    return "storage_full";
  }

  const written = await writePicturePosts({
    workspaceId,
    wanted,
    route: "weekly auto-fill (server/autoFill/picturePosts.ts)",
  });
  if (!written.ok) {
    if (written.reason === "ai_unavailable") throw new Error("The AI could not write the picture posts.");
    if (written.reason !== "ai_budget") return written.reason;
    // As pickForRun: a budget store that didn't answer may answer on a retry, a spent budget only tomorrow.
    if (written.quota.unavailable) throw new Error("Couldn't read the workspace's AI budget.");
    throw new NonRetriableError("The workspace's AI budget for today is spent.");
  }

  const style = await loadPictureStyle(setup.look);
  const refusedDays = new Set<string>();
  for (const text of written.texts) {
    const jpeg = await drawPicture(text, style);
    const file = new File([new Uint8Array(jpeg)], "picture-post.jpg", { type: "image/jpeg" });

    // The writing takes minutes. An owner who turned it off meanwhile, or a
    // time someone took, is met here, right before the picture is booked.
    const now = await readSetup(workspaceId);
    if ("stop" in now) return now.stop;
    const targetPlatforms = platformsForFiles(now.ticked, now.usable, [
      { mimeType: file.type, sizeBytes: file.size, durationSec: null },
    ]);
    if (targetPlatforms.length === 0) return "no_platform";
    let at: Date | undefined;
    for (;;) {
      [at] = await openTimes(run, times.filter((time) => !refusedDays.has(time)));
      if (!at || (await checkDailyPostLimit({ workspaceId, day: at, mode: "schedule" })) === null) break;
      refusedDays.add(at.toISOString());
    }
    if (!at) return refusedDays.size > 0 ? "daily_limit" : "no_time";

    const blob = await put(generateBlobKey(file), file, {
      access: "public",
      contentType: file.type,
      addRandomSuffix: false,
    });
    await createPostJobOnly({
      userId: now.userId,
      workspaceId,
      media: {
        storageLocation: blob.url,
        originalFilename: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        altText: altTextOfPicture(text),
        pictureWords: text.words,
      },
      baseCaption: text.caption,
      intent: "scheduled",
      scheduledFor: at,
      targetPlatforms,
      autoFillRunId: runId,
    });
  }
  return undefined;
}

function altTextOfPicture({ words, detail }: { words: string; detail: string }): string {
  if (!detail) return words;
  return `${words}${/[.!?…]$/.test(words) ? "" : "."} ${detail}`;
}

/** The run's own posts, cancelled ones too. */
function runPosts({ id, workspaceId }: Run) {
  return prisma.postJob.findMany({
    where: { workspaceId, autoFillRunId: id },
    select: { status: true, mediaItem: { select: { pictureWords: true } } },
  });
}

/**
 * The `picture-posts` step. `counts` are the ones the run has, `times` the
 * posting times `prepare` found free. Answers how many posts the run now holds,
 * photos included, and why no picture was made this time.
 */
export async function makePicturePosts(
  runId: string,
  counts: { filesConsidered: number; leftOutForChildren: number },
  times: string[],
): Promise<{ booked: number; reason?: NoPictureReason }> {
  const run = await loadRun(runId);
  const before = await runPosts(run);
  // `book` marks a run done even when it booked nothing. A done run is never
  // marked failed (markRunFailed), so a failure here would end the week with no
  // post, no email and no other try. Done again below, once this step is.
  if (before.length === 0) {
    await prisma.autoFillRun.updateMany({
      where: { id: runId, workspaceId: run.workspaceId, status: "done" },
      data: { status: "started" },
    });
  }
  const taken = await takenTimes(run.workspaceId, { start: run.periodStart, end: run.periodEnd });
  const live = (posts: typeof before) => posts.filter((post) => post.status !== "cancelled").length;
  const held = live(before) + stillFree(times, taken).length;

  let reason: NoPictureReason | undefined;
  let after: typeof before;
  try {
    reason = await bookPictures(run, times);
    after = await runPosts(run);
  } catch (error) {
    // Read from the posts, not remembered: a booking whose answer was lost counts too.
    after = await runPosts(run);
    if (after.length === 0) throw error;
    reason = "failed";
    logger.warn("[auto-fill] The picture posts failed; the run's other posts stand", {
      runId,
      workspaceId: run.workspaceId,
      error,
    });
  }

  // With no picture, the numbers `book` wrote stand: the email reads from them
  // that the owner has cancelled every post, and then stays silent.
  const hasPicture = after.some((post) => post.mediaItem?.pictureWords);
  const booked =
    before.length > 0 && run.postsBooked > 0 && !hasPicture ? live(after) : await finishRun(runId, { ...counts, times: held });
  const madeNow = after.length > before.length;
  return { booked, ...(reason && (!madeNow || reason === "failed") ? { reason } : {}) };
}
