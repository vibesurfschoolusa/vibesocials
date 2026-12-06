import { consumeFixedWindow, rateLimitWindow } from "@/lib/rateLimit";
import { releaseOnceADayKey } from "@/server/notifications/onceADay";

/**
 * R73: an owner hears about a burst of requests once per this window (lib/
 * rateLimit.ts's fixed window), not once per request; the Queue lists every
 * one. Used by the approval requests (approvalRequested.ts) and, since
 * R124-F, the client's change requests (server/reviewLink.ts).
 */
export const OWNER_EMAIL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Sends one owner's email if their slot for `scope` is free in this window,
 * or (R74) if it is taken but nothing the earlier email announced is still
 * waiting (`othersWaiting`). Only an email that went keeps the slot (R73
 * review): sendEmail answers false when Resend refuses or the day's allowance
 * holds it, and then, as after a throw, the slot this call took is given back
 * (releaseOnceADayKey), so the next request tells the owner instead of 10
 * silent minutes. A limiter that fails lets the email go (consumeFixedWindow
 * fails open).
 */
export async function sendWithinWindow(
  ownerId: string,
  scope: string,
  othersWaiting: () => Promise<boolean>,
  send: () => Promise<boolean>,
): Promise<void> {
  const slot = rateLimitWindow(ownerId, scope, OWNER_EMAIL_WINDOW_MS);
  const claim = await consumeFixedWindow({ key: slot.key, limit: 1, resetAt: slot.resetAt });
  if (!claim.allowed && (await othersWaiting())) return;
  let sent = false;
  try {
    sent = await send();
  } finally {
    if (claim.allowed && !sent) await releaseOnceADayKey(slot.key);
  }
}
