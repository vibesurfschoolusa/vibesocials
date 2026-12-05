/**
 * R96: when a refresh token ends, from the lifetime in seconds a platform sent
 * with it (LinkedIn `refresh_token_expires_in`, TikTok `refresh_expires_in`:
 * both the time left), or null when it sent none we can use. Stored as
 * `SocialConnection.refreshExpiresAt`; the week-ahead warning reads it
 * (connectionHealthSweep.ts connectionEndsAt).
 */
export function refreshExpiresAtFrom(seconds: unknown, now: number = Date.now()): Date | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? new Date(now + seconds * 1000) : null;
}
