import { prisma } from "./db";
import { emailLimitKey } from "./emailLimitKey";
import { rateLimitWindow } from "./rateLimit";

/**
 * Log in's per-(address, network) limit. auth.ts counts in it; a password
 * reset empties it (clearLoginLimitForNetwork). The other two login limits
 * stay in auth.ts: nothing clears them.
 */
export const LOGIN_EMAIL_IP_LIMIT = {
  route: "auth/login",
  limit: 10,
  windowMs: 15 * 60 * 1000,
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
 * the new one must work at once from the same network. Only this bucket is
 * emptied: a reset needs the emailed link, so whoever completes one already
 * controls the account, and the per-network and per-address buckets (which
 * limit guessing at other addresses and from many networks) stay as they are.
 * The key is checkRateLimit's own for the current window (rateLimitWindow).
 * Throws on a store error.
 */
export async function clearLoginLimitForNetwork(email: string, ip: string): Promise<void> {
  const { key } = rateLimitWindow(loginEmailIpUserId(email, ip), LOGIN_EMAIL_IP_LIMIT.route, LOGIN_EMAIL_IP_LIMIT.windowMs);
  await prisma.rateLimitEntry.deleteMany({ where: { key } });
}
