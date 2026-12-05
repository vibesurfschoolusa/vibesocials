import { UPLOAD_COUNT_WINDOW_MS, unconfirmedRuleFor } from "@/app/api/upload/uploadBudget";
import { SERVICE_STORAGE_FULL_CODE, SERVICE_STORAGE_FULL_MESSAGE } from "@/app/api/upload/uploadRefusal";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { notifyOperatorAfterResponse } from "@/server/notifications/operatorNotice";

export { SERVICE_STORAGE_FULL_CODE, SERVICE_STORAGE_FULL_MESSAGE };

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

/**
 * The window the total reads uploads through their day counters instead of
 * media rows: the orphan sweep's wait plus a day (uploadBudget.ts).
 */
export const STORAGE_COUNT_WINDOW_MS = UPLOAD_COUNT_WINDOW_MS;

/** How long one process keeps the media rows' sums (the counters are read every time). */
export const STORAGE_ROWS_CACHE_MS = 60_000;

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

/**
 * The stored total, one rule (R105-B fix round 1). Uploads that were never
 * registered as media stay in the Blob store until the orphan sweep deletes
 * them (7 days for a signed-in upload) and Vercel counts them, so media rows
 * alone would let one account fill the store with files it never registers.
 * Window W = UPLOAD_COUNT_WINDOW_MS (the sweep's wait plus a day). The total is:
 *
 * - Live media rows registered BEFORE the window, by size. Only MediaItem
 *   holds a file's size. Two rows sharing one file count twice (errs high).
 * - Every signed-in upload day counter of the window (uploadBudget.ts keeps
 *   each row for W after its day, so the rows not yet expired are exactly the
 *   window's): the bytes each token was signed for, an upper bound of what
 *   was written, registered or not. A file deleted inside the window is still
 *   counted until its counter expires: over-counted, which is the cautious side.
 * - The client links (/u): their day counter (linkBytes.ts) is kept only until
 *   the end of its day, so it counts today's link uploads; link files
 *   registered earlier in the window are counted by their live rows (under
 *   ul/). Today's registered link files are in both: over-counted by at most a
 *   day of link uploads. A link upload never registered on an earlier day is
 *   not counted (the sweep deletes those after a day).
 *
 * Left out: covers (PostJob.coverImageUrl) and report logos
 * (Workspace.logoUrl) have no size anywhere, and files waiting for deletion
 * (PendingBlobDeletion) neither. docs/OPERATING.md says the total is an
 * estimate. Counters written before this release ended with their day, so
 * for the first week only the uploads since then are counted that way.
 *
 * The media rows' sums are kept STORAGE_ROWS_CACHE_MS in this process: they
 * are the heavy part (a scan of MediaItem on every token request) and change
 * slowly, as a new file is counted by its counter, not its row, inside the
 * window. The counters are read every time: one account can sign 20 GB in
 * a minute, and a cached counter would let all of it past the ceiling.
 */
async function storedBytesNow(now: Date): Promise<number> {
  const rows = await mediaRowsBytes(now);
  const counters = await prisma.$queryRaw<{ kib: bigint | number | null }[]>`
    SELECT COALESCE(SUM("count"), 0)::bigint AS "kib" FROM "RateLimitEntry"
    WHERE "expiresAt" > ${now}
      AND ("key" LIKE '%:upload/bytes-day:%' OR "key" LIKE '%:upload-link/bytes-day:%')`;
  return rows + Number(counters[0]?.kib ?? 0) * 1024;
}

let rowsCache: { at: number; bytes: number } | null = null;

/** For tests: forget the cached media rows' sums. */
export function resetServiceStorageCacheForTest(): void {
  rowsCache = null;
}

async function mediaRowsBytes(now: Date): Promise<number> {
  const at = now.getTime();
  if (rowsCache && at >= rowsCache.at && at - rowsCache.at < STORAGE_ROWS_CACHE_MS) return rowsCache.bytes;
  const windowStart = new Date(at - STORAGE_COUNT_WINDOW_MS);
  const rows = await prisma.$queryRaw<{ settled: bigint | number | null; linkRows: bigint | number | null }[]>`
    SELECT
      (SELECT COALESCE(SUM("sizeBytes"), 0) FROM "MediaItem"
        WHERE "deletedAt" IS NULL AND "createdAt" < ${windowStart})::bigint AS "settled",
      (SELECT COALESCE(SUM("sizeBytes"), 0) FROM "MediaItem"
        WHERE "deletedAt" IS NULL AND "createdAt" >= ${windowStart}
          AND "storageLocation" LIKE '%blob.vercel-storage.com/ul/%')::bigint AS "linkRows"`;
  const bytes = Number(rows[0]?.settled ?? 0) + Number(rows[0]?.linkRows ?? 0);
  rowsCache = { at, bytes };
  return bytes;
}

/**
 * The stored total and the ceiling, or null when the total can't be read
 * within `boundMs` (an upload's SERVICE_STORAGE_READ_BOUND_MS unless a job
 * gives its own): then nothing is refused (as the email allowance's store, a
 * database blip never stops uploads). One log line.
 */
export async function readServiceStorage(
  now: Date = new Date(),
  boundMs: number = SERVICE_STORAGE_READ_BOUND_MS,
): Promise<ServiceStorage | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), boundMs);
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

/** The total when it is past 70% for a counted `workspaceId`, else null (see serviceStorageRefusal). */
async function ceilingRefuses(workspaceId: string, now: Date): Promise<ServiceStorage | null> {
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
  if (!storage || storage.storedBytes <= highBytes(storage.limitBytes)) return null;
  return storage;
}

/**
 * The one rule both upload token routes apply: refuse the file when the
 * stored total, WITH this file already in its day counter, is past 70% of the
 * ceiling, only where serviceCapApplies (unconfirmedRuleFor's `counted`).
 * The caller adds the file to its counter first (the atomic add) and gives
 * the bytes back on a refusal: two requests sent at once then each see the
 * other's file, so together they cannot pass the line (fix round 2). A
 * workspace or a total that can't be read lets it through.
 * A refusal is logged with reason "service-storage-full" and tells the
 * operator (storage-high, after the response; its hour and day cap apply).
 */
export async function serviceStorageRefusal(
  workspaceId: string,
  audience: "signed-in" | "link",
  now: Date = new Date(),
): Promise<{ error: string; code: string } | null> {
  const storage = await ceilingRefuses(workspaceId, now);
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
