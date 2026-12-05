import { unconfirmedRuleFor } from "@/app/api/upload/uploadBudget";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { utcDayRange } from "@/lib/usageLimits";
import { notifyOperatorAfterResponse } from "@/server/notifications/operatorNotice";

/**
 * R105-B: the service's own file storage ceiling. Every workspace's media
 * shares one Vercel Blob store; on Vercel's Hobby plan it holds 1 GB, and past
 * the plan's storage Blob is switched off for every customer for 30 days. The
 * per-workspace limit (5 GB) and the per-person upload day are each larger
 * than the whole store, so this ceiling is what bounds it: from 70% of it,
 * uploads to self-serve workspaces (serviceCapApplies: not the operator's, not
 * Exempt, not paying) are refused, and the operator gets the storage-high
 * notice. The operator's own and Exempt workspaces are never refused: what to
 * pay for is the operator's decision. docs/OPERATING.md says what to do.
 */

/** Vercel Hobby's Blob storage, in Vercel's decimal bytes. */
export const DEFAULT_BLOB_STORAGE_LIMIT_BYTES = 1_000_000_000;

/** The share of the ceiling at which self-serve uploads stop and the operator is told. */
export const STORAGE_HIGH_SHARE = 0.7;

/** The longest the total may take to read before an upload goes on without it. */
export const SERVICE_STORAGE_READ_BOUND_MS = 1_000;

export const SERVICE_STORAGE_FULL_CODE = "SERVICE_STORAGE_FULL";

/** Signed in (Create, Add many, Media). */
export const SERVICE_STORAGE_FULL_MESSAGE =
  "Vibe Socials' file storage is full for now, so this file wasn't uploaded. We've been told and are making room. Meanwhile, use photos and videos already in Media, or try again later.";

/** A client's upload link (/u): the client has no Media page. */
export const SERVICE_STORAGE_FULL_LINK_MESSAGE =
  "Vibe Socials' file storage is full for now, so this file wasn't uploaded. We've been told and are making room. Try again later.";

/** BLOB_STORAGE_LIMIT_BYTES when it is a whole number of bytes above zero, else Hobby's 1 GB. */
export function blobStorageLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BLOB_STORAGE_LIMIT_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_BLOB_STORAGE_LIMIT_BYTES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_BLOB_STORAGE_LIMIT_BYTES;
}

export type ServiceStorage = { storedBytes: number; limitBytes: number };

function highBytes(limitBytes: number): number {
  return Math.floor(limitBytes * STORAGE_HIGH_SHARE);
}

/** At or above 70% of the ceiling. */
export function storageIsHigh(storage: ServiceStorage): boolean {
  return storage.storedBytes >= highBytes(storage.limitBytes);
}

/** Decimal MB under 1 GB, else GB with one decimal: Vercel's own units. */
function formatStoredBytes(bytes: number): string {
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

function percentOf(storage: ServiceStorage): number {
  return Math.floor((storage.storedBytes * 100) / storage.limitBytes);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The bytes the database knows are stored. Only MediaItem holds a file's size:
 * its live rows (a soft-deleted row's file is gone) are summed, and two rows
 * sharing one file count twice, which errs high. Covers (PostJob.coverImageUrl),
 * report logos (Workspace.logoUrl) and files waiting for deletion
 * (PendingBlobDeletion) hold no size and are not counted. Added: the bytes the
 * upload tokens of today (UTC) were signed for, from the day counters of
 * uploadBudget.ts and the client links' linkBytes.ts (KiB, an upper bound on
 * what was written), less the media registered today: files uploaded and not
 * (yet) registered. Earlier days' counters are deleted by the rate limiter's
 * clean-up, so files left unregistered on earlier days (the orphan sweep keeps
 * them up to 7 days) are not counted.
 */
async function storedBytesNow(now: Date): Promise<number> {
  const { start, end } = utcDayRange(now);
  const bucket = Math.floor(now.getTime() / DAY_MS);
  const rows = await prisma.$queryRaw<{ media: bigint | number | null; tokenKib: bigint | number | null; registeredToday: bigint | number | null }[]>`
    SELECT
      (SELECT COALESCE(SUM("sizeBytes"), 0) FROM "MediaItem" WHERE "deletedAt" IS NULL)::bigint AS "media",
      (SELECT COALESCE(SUM("count"), 0) FROM "RateLimitEntry"
        WHERE "expiresAt" = ${end}
          AND ("key" LIKE ${`%:upload/bytes-day:${bucket}`} OR "key" LIKE ${`%:upload-link/bytes-day:${bucket}`}))::bigint AS "tokenKib",
      (SELECT COALESCE(SUM("sizeBytes"), 0) FROM "MediaItem" WHERE "createdAt" >= ${start})::bigint AS "registeredToday"`;
  const row = rows[0];
  const media = Number(row?.media ?? 0);
  const unregistered = Number(row?.tokenKib ?? 0) * 1024 - Number(row?.registeredToday ?? 0);
  return media + Math.max(0, unregistered);
}

/**
 * The stored total and the ceiling, or null when the total can't be read
 * within SERVICE_STORAGE_READ_BOUND_MS: then nothing is refused (as the email
 * allowance's store, a database blip never stops uploads). One log line.
 */
export async function readServiceStorage(now: Date = new Date()): Promise<ServiceStorage | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), SERVICE_STORAGE_READ_BOUND_MS);
  });
  try {
    const read = Promise.resolve()
      .then(() => storedBytesNow(now))
      .then(
        (storedBytes) => ({ storedBytes }),
        (error: unknown) => ({ error }),
      );
    const answer = await Promise.race([read, late]);
    if (answer === "late") {
      logger.warn("[storage] Couldn't read the service's stored total in time; nothing is refused", { reason: "timeout" });
      return null;
    }
    if ("error" in answer) {
      logger.warn("[storage] Couldn't read the service's stored total; nothing is refused", {
        reason: "error",
        error: answer.error instanceof Error ? answer.error.message : String(answer.error),
      });
      return null;
    }
    return { storedBytes: answer.storedBytes, limitBytes: blobStorageLimitBytes() };
  } finally {
    clearTimeout(timer);
  }
}

/** The storage-high notice, as notifyOperator's subject and lines. */
export function storageHighNotice(storage: ServiceStorage): [string, string[]] {
  return [
    `File storage is at ${percentOf(storage)}% of its ceiling`,
    [
      `Stored, as the database counts it: ${formatStoredBytes(storage.storedBytes)} of the ${formatStoredBytes(storage.limitBytes)} ceiling (BLOB_STORAGE_LIMIT_BYTES).`,
      "From 70% new uploads to self-serve workspaces are refused; your own and Exempt workspaces still upload. If the store passes the Vercel plan's storage, Vercel switches Blob off for every customer for 30 days.",
      "What to do: see 'File storage is filling' in docs/OPERATING.md. Check Vercel's Usage page, find the largest workspaces in /admin and pause any abuse, or move to a paid Vercel plan and raise BLOB_STORAGE_LIMIT_BYTES.",
    ],
  ];
}

/** The /admin line: the service's total against the ceiling. */
export function serviceStorageLine(storage: ServiceStorage | null): string {
  if (!storage) return "File storage, all workspaces: couldn't be read just now. Reload the page to try again.";
  return `File storage, all workspaces: ${formatStoredBytes(storage.storedBytes)} of the ${formatStoredBytes(storage.limitBytes)} ceiling (${percentOf(storage)}%). From 70%, uploads to self-serve workspaces are refused.`;
}

/** The total when a file of `declaredBytes` for `workspaceId` would pass 70%, else null (see serviceStorageRefusal). */
async function ceilingRefuses(workspaceId: string, declaredBytes: number, now: Date): Promise<ServiceStorage | null> {
  try {
    if (!(await unconfirmedRuleFor(workspaceId, now)).counted) return null;
  } catch (error) {
    logger.warn("[storage] Couldn't read whether the storage ceiling applies; nothing is refused", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const storage = await readServiceStorage(now);
  if (!storage || storage.storedBytes + declaredBytes <= highBytes(storage.limitBytes)) return null;
  return storage;
}

/**
 * GET /api/upload's answer after a refused upload: whether any file at all (one
 * byte) is refused now, by the same rule, so the page shows the storage
 * sentence. Neither logged as a refusal nor sent to the operator: the POST
 * that refused did both.
 */
export async function serviceStorageFull(workspaceId: string, now: Date = new Date()): Promise<{ error: string; code: string } | null> {
  return (await ceilingRefuses(workspaceId, 1, now))
    ? { error: SERVICE_STORAGE_FULL_MESSAGE, code: SERVICE_STORAGE_FULL_CODE }
    : null;
}

/**
 * The one rule both upload token routes apply: refuse a file of
 * `declaredBytes` for `workspaceId` when the stored total plus it would pass
 * 70% of the ceiling, only where serviceCapApplies (unconfirmedRuleFor's
 * `counted`). A workspace or a total that can't be read lets it through.
 * A refusal is logged with reason "service-storage-full" and tells the
 * operator (storage-high, after the response; its hour and day cap apply).
 */
export async function serviceStorageRefusal(
  workspaceId: string,
  declaredBytes: number,
  audience: "signed-in" | "link",
  now: Date = new Date(),
): Promise<{ error: string; code: string } | null> {
  const storage = await ceilingRefuses(workspaceId, declaredBytes, now);
  if (!storage) return null;
  logger.warn("[upload] Refused: the service's file storage is at its ceiling for self-serve workspaces", {
    reason: "service-storage-full",
    workspaceId,
    audience,
    storedBytes: storage.storedBytes,
    limitBytes: storage.limitBytes,
  });
  const [subject, lines] = storageHighNotice(storage);
  await notifyOperatorAfterResponse("storage-high", subject, lines);
  return {
    error: audience === "link" ? SERVICE_STORAGE_FULL_LINK_MESSAGE : SERVICE_STORAGE_FULL_MESSAGE,
    code: SERVICE_STORAGE_FULL_CODE,
  };
}
