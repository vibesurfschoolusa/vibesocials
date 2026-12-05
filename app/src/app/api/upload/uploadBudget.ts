import { BILLING_FIELDS_SELECT } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { MAX_MEDIA_BYTES } from "@/lib/mediaInput";
import { isOperatorUser } from "@/lib/operator";
import type { RateLimitResult } from "@/lib/rateLimit";
import { serviceCapApplies } from "@/server/usage/usageLog";

import { UPLOAD_DAY_LIMIT_MESSAGE, UPLOAD_PAGE_OUT_OF_DATE_MESSAGE, type UploadRefusalReason } from "./uploadRefusal";

/**
 * R2 M1: the bytes one signed-in person may ask upload tokens for in a UTC day.
 * The 120-tokens-per-15-minutes limit alone lets one account write about
 * 245 GB an hour, much of it never registered and so never counted. The size
 * a page declares is signed into the token as its maximum (route.ts), so the
 * count below is an upper bound on what was really stored.
 */
export const UPLOAD_BYTES_PER_DAY = 20 * 1024 * 1024 * 1024;

/**
 * R85-A: the bytes a day of an account whose email is not confirmed, so a
 * throwaway sign-up can't park 20 GB a day in the Blob store. Fix round 3: a
 * confirmed account has the full day from its first day. R105-B: 250 MB (it
 * was 1 GB, the whole store on Vercel Hobby); the service's storage ceiling
 * (server/usage/storageCeiling.ts) bounds the store. A whole number of KiB.
 */
export const UNCONFIRMED_UPLOAD_BYTES_PER_DAY = 250 * 1024 * 1024;

/** A page that sends no size was opened before sizes were sent: it needs a reload. */
export const UPLOAD_SIZE_MISSING_MESSAGE = UPLOAD_PAGE_OUT_OF_DATE_MESSAGE;
export const UPLOAD_EMPTY_MESSAGE = "This file is empty.";
export const UPLOAD_TOO_LARGE_MESSAGE = "File is too large (max 512 MB).";
export const UPLOAD_BYTES_LIMIT_MESSAGE = UPLOAD_DAY_LIMIT_MESSAGE;
/** The byte counter could not be reached; nothing is used up. */
export const UPLOAD_COUNTER_UNAVAILABLE_MESSAGE = "Uploads aren't available right now. Try again in a minute.";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The row's count is a 32-bit Int, so bytes are counted in KiB (20 GB fits easily). */
const KIB = 1024;

/**
 * R106-L fix round 2: the service's stored total (server/usage/storageCeiling.ts)
 * is the daily orphan sweep's measurement plus the upload day counters counted
 * since the measurement's UTC day. A measurement is used for at most this long.
 */
export const STORAGE_MEASUREMENT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * How long a day's byte counter (this one and the client links', linkBytes.ts)
 * is kept after its day: as long as a measurement taken on that day may be
 * used, since the total counts that day's counters whole. A measurement made
 * at the end of day D is used until 48 hours later, so "its day plus one day"
 * would drop day D's counter while it is still needed.
 */
export const UPLOAD_COUNTER_KEEP_AFTER_DAY_MS = STORAGE_MEASUREMENT_MAX_AGE_MS;

function dayKey(userId: string, now: number): { key: string; resetAt: Date; keepUntil: Date } {
  const bucket = Math.floor(now / DAY_MS);
  const resetAt = new Date((bucket + 1) * DAY_MS);
  return {
    key: `${userId}:upload/bytes-day:${bucket}`,
    resetAt,
    keepUntil: new Date(resetAt.getTime() + UPLOAD_COUNTER_KEEP_AFTER_DAY_MS),
  };
}

function toKib(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / 1024));
}

/** The file size the page sent as the token request's clientPayload (lib/blobKey.ts uploadSizePayload). */
export function declaredUploadSize(
  clientPayload: unknown,
): { ok: true; size: number } | { ok: false; error: string; reason: UploadRefusalReason } {
  let size: unknown;
  try {
    const parsed: unknown = typeof clientPayload === "string" ? JSON.parse(clientPayload) : null;
    size = typeof parsed === "object" && parsed !== null ? (parsed as { size?: unknown }).size : undefined;
  } catch {
    size = undefined;
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    return { ok: false, error: UPLOAD_SIZE_MISSING_MESSAGE, reason: "out-of-date" };
  }
  if (size === 0) return { ok: false, error: UPLOAD_EMPTY_MESSAGE, reason: "empty" };
  if (size > MAX_MEDIA_BYTES) return { ok: false, error: UPLOAD_TOO_LARGE_MESSAGE, reason: "too-large" };
  return { ok: true, size };
}

/**
 * R86-A: the one rule for a workspace's unconfirmed owners. `counted`: the
 * post pools count the workspace (serviceCapApplies: not the operator's, not
 * grandfathered, not paying), so the unconfirmed limits apply there.
 * `confirmedOwner`: at least one owner has confirmed their email. Throws when
 * it can't be read: each caller decides what that means.
 */
export async function unconfirmedRuleFor(
  workspaceId: string,
  now: Date = new Date(),
): Promise<{ counted: boolean; confirmedOwner: boolean }> {
  const [owners, fields] = await Promise.all([
    prisma.workspaceMember.findMany({
      where: { workspaceId, role: "owner" },
      select: { user: { select: { email: true, emailVerifiedAt: true } } },
    }),
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: BILLING_FIELDS_SELECT }),
  ]);
  return {
    counted: serviceCapApplies(fields ?? {}, owners.some((owner) => isOperatorUser(owner.user)), now),
    confirmedOwner: owners.some((owner) => owner.user.emailVerifiedAt !== null),
  };
}

/**
 * R86-A fix round 1: whether a client upload link of the workspace takes files:
 * not in a counted workspace with no confirmed owner (unconfirmedRuleFor).
 * "unknown" when that can't be read. The one answer for the upload route
 * (which refuses on "unknown"), the Media panel and the /u page (which say
 * nothing extra on "unknown").
 */
export async function linkTakesFiles(workspaceId: string, now: Date = new Date()): Promise<boolean | "unknown"> {
  try {
    const rule = await unconfirmedRuleFor(workspaceId, now);
    return !rule.counted || rule.confirmedOwner;
  } catch (error) {
    // An error, not a warning: a database that cannot be read here is an outage the logs must show.
    logger.error("[upload-link] Couldn't read whether the workspace's link takes files", {
      error: error instanceof Error ? error.message : String(error),
      workspaceId,
    });
    return "unknown";
  }
}

/**
 * R85-A: the person's bytes a day here: while their email is not confirmed,
 * UNCONFIRMED_UPLOAD_BYTES_PER_DAY in a workspace the post pools count; in the
 * operator's, a grandfathered or a paying one (serviceCapApplies) the full
 * day. A workspace that can't be read leaves the smaller day.
 */
export async function uploadDayAllowance(
  user: { email: string; emailVerifiedAt: Date | null },
  workspaceId: string,
  now: Date = new Date(),
): Promise<{ limitBytes: number; unconfirmed: boolean }> {
  const full = { limitBytes: UPLOAD_BYTES_PER_DAY, unconfirmed: false };
  if (user.emailVerifiedAt) return full;
  try {
    if (!(await unconfirmedRuleFor(workspaceId, now)).counted) return full;
  } catch (error) {
    logger.warn("[upload] Couldn't read the workspace for an unconfirmed account's upload day; the smaller day applies", {
      error: error instanceof Error ? error.message : String(error),
      workspaceId,
    });
  }
  return { limitBytes: UNCONFIRMED_UPLOAD_BYTES_PER_DAY, unconfirmed: true };
}

/**
 * Count `bytes` against the person's UTC day, as linkBytes.ts does for a link.
 * A refused file gives its share back, so a smaller one still fits, and
 * `leftBytes` says how much did (R62 pages-a-2 L1). Fails closed: each token
 * can write up to 512 MB.
 */
export async function consumeUploadDayBytes(
  userId: string,
  bytes: number,
  now: number = Date.now(),
  limitBytes: number = UPLOAD_BYTES_PER_DAY,
): Promise<RateLimitResult & { unavailable?: true; leftBytes?: number }> {
  const { key, resetAt, keepUntil } = dayKey(userId, now);
  const kib = toKib(bytes);
  const limitKib = limitBytes / KIB;
  try {
    // The key ends the day at midnight UTC; the row is kept while the stored total may need it.
    const entry = await prisma.rateLimitEntry.upsert({
      where: { key },
      create: { key, count: kib, expiresAt: keepUntil },
      update: { count: { increment: kib }, expiresAt: keepUntil },
    });
    if (entry.count <= limitKib) return { allowed: true };
    await prisma.rateLimitEntry
      .update({ where: { key }, data: { count: { decrement: kib } } })
      .catch((error: unknown) => console.error("[upload] Couldn't give back refused bytes (ignored)", error));
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt.getTime() - now) / 1000)),
      leftBytes: Math.max(0, limitKib - (entry.count - kib)) * KIB,
    };
  } catch (error) {
    console.error("[upload] Byte counter store error, failing closed", error);
    return { allowed: false, retryAfterSeconds: 60, unavailable: true };
  }
}

/**
 * Give back what a token request counted when signing then failed, so the
 * refused request leaves the day as it was. Never below zero, never throws.
 */
export async function releaseUploadDayBytes(userId: string, bytes: number, now: number = Date.now()): Promise<void> {
  const { key } = dayKey(userId, now);
  const kib = toKib(bytes);
  try {
    await prisma.rateLimitEntry.updateMany({
      where: { key, count: { gte: kib } },
      data: { count: { decrement: kib } },
    });
  } catch (error) {
    console.error("[upload] Couldn't give back a refused request's bytes (ignored)", error);
  }
}
