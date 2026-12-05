/**
 * R96: when a refresh token ends, from the lifetime in seconds a platform sent
 * with it (LinkedIn `refresh_token_expires_in`, TikTok `refresh_expires_in`:
 * both the time left), or null when it sent none we can use. Stored as
 * `SocialConnection.refreshExpiresAt`; the week-ahead warning reads it
 * (connectionHealthSweep.ts connectionEndsAt).
 */

/** Further ahead than this is not believed (both platforms say a year or less): no date. */
export const REFRESH_END_MAX_AHEAD_MS = 2 * 365 * 24 * 60 * 60 * 1000;

/**
 * How far a newly said end may differ from the stored one and still count as
 * the same. "now + time left" drifts by seconds from one refresh to the next,
 * and the warning is keyed by the exact date (expiryWarnedFor, the once-per
 * claim, the email key), so a drifting date warned the owners every day.
 */
export const REFRESH_END_TOLERANCE_MS = 60 * 60 * 1000;

/**
 * Now + `seconds`, or null for no usable date: not a positive number, or a
 * date that is not a valid time or more than REFRESH_END_MAX_AHEAD_MS ahead
 * (such a date would make the whole write fail).
 */
export function refreshExpiresAtFrom(seconds: unknown, now: number = Date.now()): Date | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const ms = seconds * 1000;
  if (!(ms <= REFRESH_END_MAX_AHEAD_MS)) return null;
  const end = new Date(now + ms);
  return Number.isNaN(end.getTime()) ? null : end;
}

/**
 * The end to write, given the stored one and the newly said one: the stored
 * date when the new one is within REFRESH_END_TOLERANCE_MS of it (so the
 * warning already sent for it is not sent again), the new one otherwise, and
 * null when there is no new one. Every writer of `refreshExpiresAt` uses it.
 */
export function keptRefreshEnd(stored: Date | string | null | undefined, next: Date | null): Date | null {
  if (next === null) return null;
  if (stored == null) return next;
  const kept = new Date(stored);
  return Math.abs(kept.getTime() - next.getTime()) <= REFRESH_END_TOLERANCE_MS ? kept : next;
}
