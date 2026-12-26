import { prisma } from "./db";
import { emailLimitKey } from "./emailLimitKey";
import { rateLimitWindow } from "./rateLimit";

/**
 * Log in's per-(address, network) limit. auth.ts counts in it; a password
 * reset empties it (clearLoginLimitsAfterReset). The per-network limit stays
 * in auth.ts: nothing clears it.
 */
export const LOGIN_EMAIL_IP_LIMIT = {
  route: "auth/login",
  limit: 10,
  windowMs: 15 * 60 * 1000,
} as const;

/** Log in's per-address hourly backstop, whatever the network; a password reset empties it too. */
export const LOGIN_EMAIL_LIMIT = {
  route: "auth/login-email",
  limit: 100,
  windowMs: 60 * 60 * 1000,
} as const;

/**
 * The limiter's userId for an (address, network) pair. R109-C: the address
 * as its keyed hash (lib/emailLimitKey.ts, normalised first), so the row
 * holds no address.
 */
export function loginEmailIpUserId(email: string, ip: string): string {
  return `email-ip:${emailLimitKey(email)}|${ip}`;
}

/** Log in's per-address backstop's userId, the address as its keyed hash too. */
export function loginEmailUserId(email: string): string {
  return `email:${emailLimitKey(email)}`;
}

/**
 * R32 new-customer L1: after 10 wrong passwords a person resets theirs, and
 * the new one must work at once from the same network. Red team follow-up
 * 2026-12-24: strangers on three networks can use up the per-address backstop
 * every hour, so it is emptied too, or the real person would have no way in.
 * Safe: a reset needs the emailed link, so whoever completes one already
 * controls the account, and the password guessed at until then no longer
 * works. The per-network bucket, which limits guessing at other addresses,
 * stays. The keys are checkRateLimit's own for the current windows
 * (rateLimitWindow). Throws on a store error.
 */
export async function clearLoginLimitsAfterReset(email: string, ip: string): Promise<void> {
  const network = rateLimitWindow(loginEmailIpUserId(email, ip), LOGIN_EMAIL_IP_LIMIT.route, LOGIN_EMAIL_IP_LIMIT.windowMs);
  const address = rateLimitWindow(loginEmailUserId(email), LOGIN_EMAIL_LIMIT.route, LOGIN_EMAIL_LIMIT.windowMs);
  await prisma.rateLimitEntry.deleteMany({ where: { key: { in: [network.key, address.key] } } });
}
