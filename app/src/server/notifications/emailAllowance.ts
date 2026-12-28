import { prisma } from "@/lib/db";
import { limitKeyHash } from "@/lib/emailLimitKey";
import { logger } from "@/lib/logger";
import { countWord } from "@/lib/plural";
import { emailDailyLimit, essentialEmailCeiling, routineEmailCeiling, utcDayKey, utcDayRange } from "@/lib/usageLimits";

/**
 * R92-E: the service's whole day of email, one counter per UTC day in the
 * rate-limit store (no table of its own). Every email goes through one Resend
 * account, and Resend's daily quota covers all of them together, so a busy day
 * of post-success emails must not use the room a password reset, a failure
 * email or an operator notice needs. sendEmailOutcome (email.ts), the one
 * sender, asks emailAllowed before each send and calls countAcceptedEmail
 * after Resend accepts one: only an accepted email counts, a keyed one once.
 *
 * A routine email is held (not sent; never retried, except a monthly report,
 * which the next run day tries again; the customer sees the post in Activity)
 * once the day's count reaches 60% of emailDailyLimit(); an essential one once
 * it reaches 80%, and the last 20% is for RESERVED_KINDS. A store that fails
 * lets the email go, as the account-email caps do.
 *
 * R100-I: a store that does not answer within EMAIL_STORE_BOUND_MS lets it go
 * too. In a Neon outage the connections hang rather than fail, and the
 * operator's notice of that outage (operatorNotice.ts) has under a second to
 * be sent. A security notice to an account holder is never held (it is still
 * counted): the old address's email after an email change carries the only
 * undo link.
 */

export type EmailPriority = "routine" | "essential";

/** The label postOutcomeEmail.ts gives an outcome email that reports only successes. */
export const POST_SUCCESS_EMAIL_LABEL = "post-success";

/**
 * The email kinds (sendEmail's label, else its idempotency key's first
 * segment) that are routine: a post that only succeeded, a new Google review
 * alert (server/jobs/reviewAlerts.ts), a client-upload notice (server/uploadLink.ts),
 * a new-member notice (memberJoinedEmail.ts; the Team list shows who joined),
 * a monthly report (server/jobs/monthlyReportEmail.ts; R105-B: on the 1st about
 * 40 workspaces' reports would use the whole day; a held one is sent on the
 * next run day), the Monday email (server/jobs/mondayEmail.ts; a held one is
 * not sent again). Every other kind is essential.
 */
const ROUTINE_KINDS: ReadonlySet<string> = new Set([POST_SUCCESS_EMAIL_LABEL, "reviews", "client-upload", "member-joined", "monthly-report", "monday-email"]);

export function emailPriority(kind: string): EmailPriority {
  return ROUTINE_KINDS.has(kind) ? "routine" : "essential";
}

/** The label lib/accountEmails.ts gives a security notice: never held, still counted. */
export const SECURITY_NOTICE_EMAIL_LABEL = "security-notice";

/**
 * Red team follow-up 2026-12-24: the essential kinds that may use the last 20%
 * of the day: account emails, payment emails (server/billing) and notices to
 * the operators. A security notice is never held at all.
 */
const RESERVED_KINDS: ReadonlySet<string> = new Set([
  "account-email",
  "billing",
  "stripe-payment-failed",
  "operator-notice",
  "free-run-ceiling",
]);

function dayCeiling(kind: string, limit: number): number {
  if (emailPriority(kind) === "routine") return routineEmailCeiling(limit);
  return RESERVED_KINDS.has(kind) ? limit : essentialEmailCeiling(limit);
}

/**
 * Red team 2026-12-24: the share of the day one address may get, so no loop of
 * actions that email someone can use everyone's day. Account emails have their
 * own caps (lib/accountEmails.ts), security notices are never held, and
 * operator notices go to the operators, so those are neither held nor counted.
 * As in the whole day, routine email stops at 60% of the share, so an owner's
 * success emails never use the room their failure emails need.
 */
const RECIPIENT_SHARE = 0.3;
const NOT_IN_RECIPIENT_SHARE: ReadonlySet<string> = new Set([SECURITY_NOTICE_EMAIL_LABEL, "account-email", "operator-notice", "free-run-ceiling"]);
const recipientKey = (day: string, to: string) => `emails-to:${day}:${limitKeyHash(to.trim().toLowerCase())}`;

/** The address's row for the day, or null when this kind is not in its share. */
function recipientRow(day: string, kind: string, to: string | undefined): string | null {
  return to && !NOT_IN_RECIPIENT_SHARE.has(kind) ? recipientKey(day, to) : null;
}

/**
 * R100-I: the longest the store may take to read the day's count, or to count
 * an accepted email, before the send goes on without it. Two of these, plus
 * Resend's answer, fit inside a quick operator notice's 0.7 seconds of sending.
 */
export const EMAIL_STORE_BOUND_MS = 200;

/** `work`, or a rejection once EMAIL_STORE_BOUND_MS has passed (the work itself goes on). */
async function withinStoreBound<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the store did not answer within ${EMAIL_STORE_BOUND_MS} ms`)), EMAIL_STORE_BOUND_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const sentKey = (day: string) => `emails-sent:${day}`;
const heldKey = (day: string) => `emails-held:${day}`;
const heldEssentialKey = (day: string) => `emails-held-essential:${day}`;
const refusedKey = (day: string) => `emails-refused:${day}`;
/** A keyed email counted once: Resend keeps an idempotency key 24 hours, and so does this mark. */
const keyMark = (idempotencyKey: string) => `email-key:${idempotencyKey}`;
const KEY_MARK_MS = 24 * 60 * 60 * 1000;
/**
 * R93-F: a held email's mark for its UTC day. The identity is its idempotency
 * key, else its kind and recipient, hashed so the store holds no address
 * (R109-C: keyed, lib/emailLimitKey.ts, so a guessed address can't be checked).
 */
const heldOnceKey = (day: string, identity: string) => `email-held-once:${day}:${limitKeyHash(identity)}`;

/** What tells one held email from another: sendEmailOutcome passes both. */
export type HeldEmailIdentity = { idempotencyKey?: string; to?: string };

/** The held and refused counts live past the next morning's self-check (07:35 UTC). */
const KEEP_COUNTS_MS = 2 * 24 * 60 * 60 * 1000;

const isUniqueClash = (error: unknown) => (error as { code?: unknown } | null)?.code === "P2002";

/** Add one to a held or refused count. Logged, never thrown: the count is for the morning's check. */
async function addOne(key: string, now: Date): Promise<void> {
  try {
    await withinStoreBound(
      prisma.rateLimitEntry.upsert({
        where: { key },
        create: { key, count: 1, expiresAt: new Date(utcDayRange(now).end.getTime() + KEEP_COUNTS_MS) },
        update: { count: { increment: 1 } },
      }),
    );
  } catch (error) {
    console.error("[Notifications] Email count store error (ignored)", error);
  }
}

/**
 * R93-F: whether this held email is the first of its identity today. A notice
 * tried again (onceADay.ts lets its claim go when nothing went out) would
 * otherwise be counted at every try. A store error counts it: the count is a
 * warning, and a missed one hides a full day.
 */
async function firstHoldToday(kind: string, identity: HeldEmailIdentity, now: Date): Promise<boolean> {
  const id = identity.idempotencyKey ? `key:${identity.idempotencyKey}` : `to:${kind}:${(identity.to ?? "").trim().toLowerCase()}`;
  try {
    await withinStoreBound(
      prisma.rateLimitEntry.create({
        data: { key: heldOnceKey(utcDayKey(now), id), count: 1, expiresAt: utcDayRange(now).end },
      }),
    );
    return true;
  } catch (error) {
    if (isUniqueClash(error)) return false;
    console.error("[Notifications] Email count store error (ignored)", error);
    return true;
  }
}

/**
 * Whether one more email of `kind` may go now: a read of the day's count, never
 * a use of it (only an email Resend accepted counts, countAcceptedEmail). Two
 * sends at once may both pass at the ceiling; that small overshoot is accepted.
 * A held email is counted for the self-check, routine and essential apart,
 * once a day per identity (its idempotency key, else its kind and recipient).
 */
export async function emailAllowed(
  kind: string,
  now: Date = new Date(),
  identity: HeldEmailIdentity = {},
): Promise<boolean> {
  if (kind === SECURITY_NOTICE_EMAIL_LABEL) return true;
  const day = utcDayKey(now);
  const limit = emailDailyLimit();
  const priority = emailPriority(kind);
  const ceiling = dayCeiling(kind, limit);
  const toKey = recipientRow(day, kind, identity.to);
  const countAt = async (key: string) =>
    (await prisma.rateLimitEntry.findUnique({ where: { key }, select: { count: true } }))?.count ?? 0;
  let sent: number;
  let sentToAddress: number;
  try {
    [sent, sentToAddress] = await withinStoreBound(Promise.all([countAt(sentKey(day)), toKey ? countAt(toKey) : 0]));
  } catch (error) {
    console.error("[Notifications] Email count store error, letting the email go", error);
    return true;
  }
  const share = Math.floor(limit * RECIPIENT_SHARE);
  const addressFull = sentToAddress >= (priority === "routine" ? routineEmailCeiling(share) : share);
  if (sent < ceiling && !addressFull) return true;
  logger.warn(
    addressFull
      ? "[Notifications] Email held: this address has had its share of the day's email"
      : "[Notifications] Email held: the day's email allowance is used",
    { kind, priority, limit },
  );
  if (await firstHoldToday(kind, identity, now)) {
    await addOne(priority === "routine" ? heldKey(day) : heldEssentialKey(day), now);
  }
  return false;
}

/**
 * Resend accepted an email (a fresh acceptance, not its already_sent answer):
 * count it in the day. A keyed email counts once per key, so a retry after a
 * lost answer, a replay and the two halves of a Feed and Story pair count once.
 * Logged, never thrown, and never longer than EMAIL_STORE_BOUND_MS (R100-I).
 */
export async function countAcceptedEmail(
  idempotencyKey: string | undefined,
  now: Date = new Date(),
  sent: { kind: string; to: string } | null = null,
): Promise<void> {
  try {
    await withinStoreBound(countAccepted(idempotencyKey, now, sent));
  } catch (error) {
    console.error("[Notifications] Email count store error (ignored)", error);
  }
}

async function countAccepted(
  idempotencyKey: string | undefined,
  now: Date,
  sent: { kind: string; to: string } | null,
): Promise<void> {
  if (idempotencyKey) {
    const key = keyMark(idempotencyKey);
    const expiresAt = new Date(now.getTime() + KEY_MARK_MS);
    try {
      await prisma.rateLimitEntry.create({ data: { key, count: 1, expiresAt } });
    } catch (error) {
      if (!isUniqueClash(error)) throw error;
      // Counted already, unless that mark outlived Resend's 24 hours (a new send).
      const renewed = await prisma.rateLimitEntry.updateMany({ where: { key, expiresAt: { lte: now } }, data: { expiresAt } });
      if (renewed.count === 0) return;
    }
  }
  const day = utcDayKey(now);
  const toKey = sent ? recipientRow(day, sent.kind, sent.to) : null;
  await Promise.all(
    [sentKey(day), ...(toKey ? [toKey] : [])].map((key) =>
      prisma.rateLimitEntry.upsert({
        where: { key },
        create: { key, count: 1, expiresAt: utcDayRange(now).end },
        update: { count: { increment: 1 } },
      }),
    ),
  );
}

/** Resend refused an email for its daily or monthly quota: counted for the self-check. */
export async function countResendQuotaRefusal(now: Date = new Date()): Promise<void> {
  await addOne(refusedKey(utcDayKey(now)), now);
}

/**
 * The daily self-check's line about the UTC day before `now`, or null when
 * nothing was held or refused (or the store can't be read). Parts that are
 * zero are left out.
 */
export async function emailAllowanceSelfCheckLine(now: Date): Promise<string | null> {
  const day = utcDayKey(new Date(utcDayRange(now).start.getTime() - 1));
  let rows: Array<{ key: string; count: number }>;
  try {
    rows = await prisma.rateLimitEntry.findMany({
      where: { key: { in: [heldKey(day), heldEssentialKey(day), refusedKey(day)] } },
      select: { key: true, count: true },
    });
  } catch (error) {
    logger.warn("[Notifications] Couldn't read yesterday's email counts", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const countOf = (key: string) => Math.max(0, rows.find((row) => row.key === key)?.count ?? 0);
  const held = countOf(heldKey(day));
  const heldEssential = countOf(heldEssentialKey(day));
  const refused = countOf(refusedKey(day));
  const was = (n: number) => countWord(n, "was", "were");
  const parts = [
    held > 0
      ? `${held} routine ${countWord(held, "email", "emails")} (post successes, review alerts, uploads, new members, reports) ${was(held)} held to keep room for important ones`
      : null,
    heldEssential > 0
      ? `${heldEssential} important ${countWord(heldEssential, "email", "emails")} ${was(heldEssential)} held at the limit`
      : null,
    refused > 0 ? `${refused} ${countWord(refused, "email", "emails")} ${was(refused)} refused by Resend` : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  // R115-C: the limit in force, so a raise that never took effect shows.
  return `Yesterday ${joined}. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT (now ${emailDailyLimit()}).`;
}
