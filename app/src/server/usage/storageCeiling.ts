import { STORAGE_MEASUREMENT_MAX_AGE_MS, unconfirmedRuleFor } from "@/app/api/upload/uploadBudget";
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
 * pay for is the operator's decision; their uploads from 70% send the notice
 * too (R124-F). docs/OPERATING.md says what to do.
 */

/** Vercel Hobby's Blob storage, in Vercel's decimal bytes. */
export const DEFAULT_BLOB_STORAGE_LIMIT_BYTES = 1_000_000_000;

/** The share of the ceiling at which self-serve uploads stop and the operator is told. */
export const STORAGE_HIGH_SHARE = 0.7;

/** The longest the total may take to read before an upload goes on without it. */
export const SERVICE_STORAGE_READ_BOUND_MS = 1_000;

/**
 * R106-L fix round 2: the daily orphan sweep's measurement of the store (the
 * sum of every file it listed, less the ones it deleted) is kept in one
 * RateLimitEntry row under this key: `count` holds the total in KiB, and
 * `expiresAt` is the time its listing started plus STORAGE_MEASUREMENT_ROW_KEEP_MS.
 * No schema change. The rate limiter's clean-up deletes only rows whose expiry
 * has passed, and the next sweep replaces this one every day, so it is never
 * cleaned up while it matters.
 */
export const STORAGE_MEASUREMENT_KEY = "storage-measured";
export const STORAGE_MEASUREMENT_ROW_KEEP_MS = 400 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** The row's count is a 32-bit Int: KiB, at most this many (about 2 TiB). */
const MAX_INT = 2_147_483_647;

/** A client's upload link (/u): the client has no Media page. */
export const SERVICE_STORAGE_FULL_LINK_MESSAGE =
  "Vibe Socials' file storage is full for now, so this file wasn't uploaded. We've been told. Try again later, or send the file to the business another way.";

/** BLOB_STORAGE_LIMIT_BYTES when it is a whole number of bytes above zero, else Hobby's 1 GB. */
export function blobStorageLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BLOB_STORAGE_LIMIT_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_BLOB_STORAGE_LIMIT_BYTES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_BLOB_STORAGE_LIMIT_BYTES;
}

export type ServiceStorage = { storedBytes: number; limitBytes: number; measuredAt: Date };

/**
 * What the total can be: measured (a measurement at most 48 hours old, plus
 * the uploads counted since its day), or not measured (none, or the latest is
 * older: then nothing is refused, and the daily self-check says so).
 */
export type StorageReading =
  | { measured: true; storage: ServiceStorage }
  | { measured: false; lastMeasuredAt: Date | null };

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

/** "2026-12-05 00:01 UTC". */
function utcMinute(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * R106-L fix round 3: the sweep lists four places only (files at the root, and
 * the `ul/`, `covers/` and `logos/` folders); a root listing in folded mode
 * gives other folders as names, not files. Media stored anywhere else is not
 * listed, such as Media uploads before 2026-07-11 at `<userId>/<ts>-<name>`
 * (server/storage/vercelBlobStorage.ts), kept while never posted. Their live
 * MediaItem rows are added by size, in one SQL sum when the measurement is
 * recorded (no extra list calls). A stored address with a folder that is not
 * one of the three listed ones is counted; a root file or one in a listed
 * folder is not, as the sweep already measured it. Two rows sharing one file
 * count twice (errs high). Covers and logos elsewhere have no size and are
 * not counted.
 */
async function bytesOutsideMeasuredPlaces(): Promise<number> {
  const rows = await prisma.$queryRaw<{ bytes: bigint | number | null }[]>`
    SELECT COALESCE(SUM("sizeBytes"), 0)::bigint AS "bytes" FROM "MediaItem"
    WHERE "deletedAt" IS NULL
      AND "storageLocation" LIKE ${"%://%/%/%"}
      AND "storageLocation" NOT LIKE ${"%://%/ul/%"}
      AND "storageLocation" NOT LIKE ${"%://%/covers/%"}
      AND "storageLocation" NOT LIKE ${"%://%/logos/%"}`;
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * The sweep's write, only after it listed every source: the listed total plus
 * the media rows stored outside the listed places. Never throws: a failed
 * read or write is logged and the previous measurement stays.
 */
export async function recordStorageMeasurement(measurement: { totalBytes: number; startedAt: Date }): Promise<void> {
  const expiresAt = new Date(measurement.startedAt.getTime() + STORAGE_MEASUREMENT_ROW_KEEP_MS);
  try {
    const totalBytes = measurement.totalBytes + (await bytesOutsideMeasuredPlaces());
    const count = Math.min(MAX_INT, Math.ceil(Math.max(0, totalBytes) / 1024));
    await prisma.rateLimitEntry.upsert({
      where: { key: STORAGE_MEASUREMENT_KEY },
      create: { key: STORAGE_MEASUREMENT_KEY, count, expiresAt },
      update: { count, expiresAt },
    });
  } catch (error) {
    logger.warn("[storage] Couldn't record the store's measured total; the previous one stays", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The stored total, one rule (R106-L fix round 2): the latest measurement of
 * the store by the daily orphan sweep, if at most STORAGE_MEASUREMENT_MAX_AGE_MS
 * old, plus every upload day counter (signed-in, uploadBudget.ts, and client
 * link, linkBytes.ts) counted on or after the measurement's UTC day. That day's
 * counters are counted whole, though the measurement already saw the files
 * uploaded before its listing: a cautious over-count of about a minute, as
 * the sweep runs at 00:01 UTC (R107-L; at 06:25 it was six hours of the US
 * evening, enough to refuse self-serve uploads the next day). A counter
 * holds the size a page declared for its token, so a token that never uploads
 * counts only until the next measurement, which sees what is really stored.
 * The counters are read on every request: one account can sign 20 GB in a
 * minute.
 */
async function readingNow(now: Date): Promise<StorageReading> {
  const row = await prisma.rateLimitEntry.findUnique({
    where: { key: STORAGE_MEASUREMENT_KEY },
    select: { count: true, expiresAt: true },
  });
  if (!row) return { measured: false, lastMeasuredAt: null };
  const measuredAt = new Date(new Date(row.expiresAt).getTime() - STORAGE_MEASUREMENT_ROW_KEEP_MS);
  if (now.getTime() - measuredAt.getTime() > STORAGE_MEASUREMENT_MAX_AGE_MS) {
    return { measured: false, lastMeasuredAt: measuredAt };
  }
  const fromDay = Math.floor(measuredAt.getTime() / DAY_MS);
  // The key ends in the counter's day (`...:bytes-day:<day>`).
  const counters = await prisma.$queryRaw<{ kib: bigint | number | null }[]>`
    SELECT COALESCE(SUM("count"), 0)::bigint AS "kib" FROM "RateLimitEntry"
    WHERE "expiresAt" > ${now}
      AND ("key" LIKE '%:upload/bytes-day:%' OR "key" LIKE '%:upload-link/bytes-day:%')
      AND CAST(substring("key" from '[0-9]+$') AS bigint) >= ${fromDay}`;
  return {
    measured: true,
    storage: {
      storedBytes: row.count * 1024 + Number(counters[0]?.kib ?? 0) * 1024,
      limitBytes: blobStorageLimitBytes(),
      measuredAt,
    },
  };
}

/**
 * The reading, or null when it can't be read within `boundMs` (an upload's
 * SERVICE_STORAGE_READ_BOUND_MS unless a job gives its own): then nothing is
 * refused (as the email allowance's store, a database blip never stops
 * uploads). One log line.
 */
export async function readServiceStorage(
  now: Date = new Date(),
  boundMs: number = SERVICE_STORAGE_READ_BOUND_MS,
): Promise<StorageReading | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), boundMs);
  });
  try {
    const read = Promise.resolve()
      .then(() => readingNow(now))
      .then(
        (reading) => ({ reading }),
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
    return answer.reading;
  } finally {
    clearTimeout(timer);
  }
}

/** The storage-high notice, as notifyOperator's subject and lines. */
export function storageHighNotice(storage: ServiceStorage): [string, string[]] {
  return [
    `File storage is at ${percentOf(storage)}% of its ceiling`,
    [
      `Stored: ${formatStoredBytes(storage.storedBytes)} of the ${formatStoredBytes(storage.limitBytes)} ceiling (BLOB_STORAGE_LIMIT_BYTES): measured ${utcMinute(storage.measuredAt)} by the orphan sweep, plus uploads since.`,
      "From 70% new uploads to self-serve workspaces are refused; your own and Exempt workspaces still upload. If the store passes the Vercel plan's storage, Vercel switches Blob off for every customer for 30 days.",
      // R107-L: each line fits OPERATOR_LINE_MAX, or the email cuts it.
      "What to do: see 'File storage is filling' in docs/OPERATING.md. Check Vercel's Usage page and find the largest workspaces in /admin.",
      "Pausing one stops its uploads but frees nothing; ask its owner to delete what they don't need.",
      "More room otherwise comes only from customers deleting files, retention of posted media, or a paid Vercel plan with a higher BLOB_STORAGE_LIMIT_BYTES (the owner's decision).",
    ],
  ];
}

/** The notice when the store hasn't been measured for over 48 hours, or ever: as notifyOperator's subject and lines. */
export function storageUnmeasuredNotice(lastMeasuredAt: Date | null): [string, string[]] {
  return [
    lastMeasuredAt ? `File storage couldn't be measured since ${utcMinute(lastMeasuredAt)}` : "File storage hasn't been measured yet",
    [
      "The storage ceiling has no measurement under 48 hours old, so uploads are not held back by it until the store is measured again.",
      "What to check: the orphan-blob-sweep runs in Inngest (daily at 00:01 UTC). It measures the store only when it finishes listing every file: a run that ran out of time, could not list storage or did not run records nothing. See 'File storage is filling' in docs/OPERATING.md.",
    ],
  ];
}

/** The /admin line: the measured total and its time against the ceiling. */
export function serviceStorageLine(reading: StorageReading | null): string {
  if (!reading) return "File storage, all workspaces: couldn't be read just now. Reload the page to try again.";
  if (!reading.measured) {
    return reading.lastMeasuredAt
      ? `File storage, all workspaces: not measured since ${utcMinute(reading.lastMeasuredAt)}. Uploads are not held back until the daily sweep measures it again.`
      : "File storage, all workspaces: not measured yet. Uploads are not held back until the daily sweep measures it.";
  }
  const { storage } = reading;
  return `File storage, all workspaces: ${formatStoredBytes(storage.storedBytes)} of the ${formatStoredBytes(storage.limitBytes)} ceiling (${percentOf(storage)}%): measured ${utcMinute(storage.measuredAt)}, plus uploads since. From 70%, uploads to self-serve workspaces are refused.`;
}

/**
 * R124-F: an upload the ceiling never refuses still tells the operator when
 * the total reaches 70%. Every client workspace is the operator's and one
 * client link takes 20 GB a day, so the refusal and the 07:35 self-check alone
 * could see the store pass Vercel's wall first. The same bounded read: one
 * that fails or is late sends nothing and holds nothing up.
 */
async function noticeIfHigh(now: Date): Promise<void> {
  const reading = await readServiceStorage(now);
  if (!reading?.measured || !storageIsHigh(reading.storage)) return;
  const [subject, lines] = storageHighNotice(reading.storage);
  await notifyOperatorAfterResponse("storage-high", subject, lines);
}

/** The total when it is past 70% for a counted `workspaceId`, else null (see serviceStorageRefusal). */
async function ceilingRefuses(workspaceId: string, now: Date): Promise<ServiceStorage | null> {
  let counted: boolean;
  try {
    ({ counted } = await unconfirmedRuleFor(workspaceId, now));
  } catch (error) {
    logger.warn("[storage] Couldn't read whether the storage ceiling applies; nothing is refused", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (!counted) {
    await noticeIfHigh(now);
    return null;
  }
  const reading = await readServiceStorage(now);
  // Not measured (none, or over 48 hours old): let through; the self-check tells the operator.
  if (!reading?.measured || reading.storage.storedBytes <= highBytes(reading.storage.limitBytes)) return null;
  return reading.storage;
}

/**
 * The one rule both upload token routes apply: refuse the file when the
 * stored total, WITH this file already in its day counter, is past 70% of the
 * ceiling, only where serviceCapApplies (unconfirmedRuleFor's `counted`).
 * The caller adds the file to its counter first (the atomic add) and gives
 * the bytes back on a refusal: two requests sent at once then each see the
 * other's file, so together they cannot pass the line (fix round 2). A
 * workspace or a total that can't be read, or a store not measured in 48
 * hours, lets it through.
 * A refusal is logged with reason "service-storage-full" and tells the
 * operator (storage-high, after the response; its hour and day cap apply).
 * Where the ceiling doesn't apply, a file that takes the total to 70% is let
 * through and sends the same notice (R124-F).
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
