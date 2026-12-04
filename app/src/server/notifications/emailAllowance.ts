import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { countWord } from "@/lib/plural";
import { emailDailyLimit, routineEmailCeiling, utcDayKey, utcDayRange } from "@/lib/usageLimits";

/**
 * R92-E: the service's whole day of email, one counter per UTC day in the
 * rate-limit store (no table of its own). Every email goes through one Resend
 * account, and Resend's daily quota covers all of them together, so a busy day
 * of post-success emails must not use the room a password reset, a failure
 * email or an operator notice needs. sendEmailOutcome (email.ts), the one
 * sender, asks takeEmailAllowance before each send.
 *
 * A routine email is held (not sent, never retried: the customer sees the post
 * in Activity) once the day's count reaches 60% of emailDailyLimit(); every
 * other email goes while the count is under the limit. A store that fails lets
 * the email go, as the account-email caps do.
 */

export type EmailPriority = "routine" | "essential";

/** The label postOutcomeEmail.ts gives an outcome email that reports only successes. */
export const POST_SUCCESS_EMAIL_LABEL = "post-success";

/**
 * The email kinds (sendEmail's label, else its idempotency key's first
 * segment) that are routine: a post that only succeeded, a new Google review
 * alert (server/jobs/reviewAlerts.ts), a client-upload notice (server/uploadLink.ts).
 * Every other kind is essential.
 */
const ROUTINE_KINDS: ReadonlySet<string> = new Set([POST_SUCCESS_EMAIL_LABEL, "reviews", "client-upload"]);

export function emailPriority(kind: string): EmailPriority {
  return ROUTINE_KINDS.has(kind) ? "routine" : "essential";
}

const sentKey = (day: string) => `emails-sent:${day}`;
const heldKey = (day: string) => `emails-held:${day}`;
const refusedKey = (day: string) => `emails-refused:${day}`;

/** The held and refused counts live past the next morning's self-check (07:35 UTC). */
const KEEP_COUNTS_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Count one email against the day when the count is under `below`: a
 * conditional increment, so two sends at once can't both take the last place.
 */
async function claimPlace(key: string, below: number, expiresAt: Date): Promise<boolean> {
  if (below <= 0) return false;
  const bump = () =>
    prisma.rateLimitEntry.updateMany({ where: { key, count: { lt: below } }, data: { count: { increment: 1 } } });
  if ((await bump()).count > 0) return true;
  try {
    await prisma.rateLimitEntry.create({ data: { key, count: 1, expiresAt } });
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
  }
  // The day's row exists (full, or made by another send just now): one more try.
  return (await bump()).count > 0;
}

/** Add one to a held or refused count. Logged, never thrown: the count is for the morning's check. */
async function addOne(key: string, now: Date): Promise<void> {
  try {
    await prisma.rateLimitEntry.upsert({
      where: { key },
      create: { key, count: 1, expiresAt: new Date(utcDayRange(now).end.getTime() + KEEP_COUNTS_MS) },
      update: { count: { increment: 1 } },
    });
  } catch (error) {
    console.error("[Notifications] Email count store error (ignored)", error);
  }
}

/**
 * Whether one more email of `kind` may go now; when it may, it is counted in
 * the day. A held routine email is counted for the self-check.
 */
export async function takeEmailAllowance(kind: string, now: Date = new Date()): Promise<boolean> {
  const day = utcDayKey(now);
  const limit = emailDailyLimit();
  const priority = emailPriority(kind);
  const below = priority === "routine" ? routineEmailCeiling(limit) : limit;
  try {
    if (await claimPlace(sentKey(day), below, utcDayRange(now).end)) return true;
  } catch (error) {
    console.error("[Notifications] Email count store error, letting the email go", error);
    return true;
  }
  logger.warn("[Notifications] Email held: the day's email allowance is used", { kind, priority, limit });
  if (priority === "routine") await addOne(heldKey(day), now);
  return false;
}

/** Resend refused an email for its daily or monthly quota: counted for the self-check. */
export async function countResendQuotaRefusal(now: Date = new Date()): Promise<void> {
  await addOne(refusedKey(utcDayKey(now)), now);
}

/**
 * The daily self-check's line about the UTC day before `now`, or null when
 * nothing was held or refused (or the store can't be read).
 */
export async function emailAllowanceSelfCheckLine(now: Date): Promise<string | null> {
  const day = utcDayKey(new Date(utcDayRange(now).start.getTime() - 1));
  let rows: Array<{ key: string; count: number }>;
  try {
    rows = await prisma.rateLimitEntry.findMany({
      where: { key: { in: [heldKey(day), refusedKey(day)] } },
      select: { key: true, count: true },
    });
  } catch (error) {
    logger.warn("[Notifications] Couldn't read yesterday's email counts", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const held = rows.find((row) => row.key === heldKey(day))?.count ?? 0;
  const refused = rows.find((row) => row.key === refusedKey(day))?.count ?? 0;
  if (held <= 0 && refused <= 0) return null;
  return (
    `Yesterday ${held} routine ${countWord(held, "email", "emails")} (post successes, review alerts, upload notices) ` +
    `${countWord(held, "was", "were")} held to keep room for important ones, and ${refused} ${countWord(refused, "email", "emails")} ` +
    `${countWord(refused, "was", "were")} refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT.`
  );
}
