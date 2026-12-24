import { emailLimitKey } from "@/lib/emailLimitKey";
import { logger } from "@/lib/logger";
import { consumeFixedWindow } from "@/lib/rateLimit";
import { utcDayKey, utcDayRange } from "@/lib/usageLimits";

/**
 * Red team 2026-12-24: each of these notices follows an action one person can
 * repeat (change a password, delete and make an account, join and leave), and
 * all email shares one day's allowance. So one address gets
 * at most this many of a kind in a UTC day; the first ones have told them.
 * The email-change notice is not here: it carries the only undo link.
 */
export const DAILY_NOTICE_CAPS = {
  "password-changed": 3,
  "account-deleted": 3,
  "member-joined": 10,
} as const;

/** Whether one more notice of `kind` may go to `to` today. A store that can't count lets it go. */
export async function dailyNoticeAllowed(kind: keyof typeof DAILY_NOTICE_CAPS, to: string): Promise<boolean> {
  const now = new Date();
  const { allowed } = await consumeFixedWindow({
    key: `notice-day:${kind}:${emailLimitKey(to)}:${utcDayKey(now)}`,
    limit: DAILY_NOTICE_CAPS[kind],
    resetAt: utcDayRange(now).end,
  });
  if (!allowed) logger.warn("[Notifications] Notice skipped: this address has had today's notices of this kind", { kind });
  return allowed;
}
