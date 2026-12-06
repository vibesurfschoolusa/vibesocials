import { FETCH_TIMEOUT_CODE } from "@/lib/fetchWithTimeout";
import { isAppCredentialsRefusal } from "@/lib/publishFailureText";
import { pinterestApiEnv, pinterestConnectionApiEnv } from "@/lib/pinterestApi";

// Roadmap Phase 4: connection health / reconnect flag.
//
// `SocialConnection.expiresAt` is only the short-lived access-token expiry
// (~1h for Google/YouTube/GBP, auto-refreshed on use; ~24h TikTok; `null` for
// X). It is NOT a health signal — the app already treats a past `expiresAt`
// as "refresh now," not "broken." The real signal that a connection is
// actually dead is a token *refresh* terminally failing (Google
// `invalid_grant`) or a platform client mapping an upstream 401 to its
// `*_RECONNECT_REQUIRED` code (Instagram/LinkedIn, which cannot refresh).
//
// This is the single, shared choke point every platform client calls on
// those terminal failures, so the flag-writing shape lives in one place.

/**
 * Code of the error a refresher throws when its terminal failure was NOT
 * flagged because another process already changed the stored tokens
 * ({@link markConnectionNeedsReconnect} returned "superseded").
 * `refreshConnectionToken` (connectionRefresh.ts) catches it and returns the
 * stored row; it never reaches a user or a PostJobResult.
 */
export const TOKEN_REFRESH_SUPERSEDED_CODE = "TOKEN_REFRESH_SUPERSEDED";

/**
 * 2026-11-01 scale audit (jobs, token refresh): thrown by a refresher in place
 * of its reconnect error when the guarded flag was refused. Fixed, token-free
 * message.
 */
export function tokenRefreshSupersededError(): Error & { code: string } {
  const error = new Error(
    "The connection's tokens were already refreshed by another process.",
  ) as Error & { code: string };
  error.code = TOKEN_REFRESH_SUPERSEDED_CODE;
  return error;
}

/**
 * Code of the error a publish client throws when the platform rejected its
 * token (401) but the stored tokens are no longer the ones that call used, so
 * the connection was NOT flagged ({@link flagRejectedToken} returned
 * "superseded"). A plain, retryable failure: the call was rejected, so nothing
 * was posted, and the retry re-reads the connection.
 */
export const CONNECTION_TOKEN_CHANGED_CODE = "CONNECTION_TOKEN_CHANGED";

/**
 * 2026-11-02 scale audit (jobs, token refresh): thrown in place of a platform's
 * `*_RECONNECT_REQUIRED` when the guarded flag was refused. Fixed, token-free
 * message.
 */
export function connectionTokenChangedError(): Error & { code: string } {
  const error = new Error(
    "This connection was refreshed or reconnected while publishing. Please retry.",
  ) as Error & { code: string };
  error.code = CONNECTION_TOKEN_CHANGED_CODE;
  return error;
}

/**
 * Mark a `SocialConnection` as needing reconnect after a terminal auth
 * failure. Writes ONLY `needsReconnect` + the two diagnostic fields — NEVER
 * `accessToken`/`refreshToken` — preserving the never-overwrite-refreshToken
 * invariant pinned in `googleTokens.ts` / `linkedinClient.ts`.
 *
 * Best-effort: a failure to persist the flag is logged, not thrown, so it
 * can never mask or replace the original auth error the caller is about to
 * throw — that error (and its code) is the outcome that actually matters to
 * the user and to `PostJobResult.errorCode`.
 *
 * `opts.expected` (2026-11-01 scale audit, jobs, token refresh): the tokens the
 * failed refresh used. Two processes can refresh one connection at once, and
 * TikTok rotates its refresh token, so the loser gets `invalid_grant` for a
 * token the winner already replaced; flagging then would mark a working
 * connection dead and email its owners. With `expected`, the stored tokens are
 * re-read first and, if either differs, NOTHING is written and the result is
 * "superseded" (also when the row is gone: there is nothing to flag). The
 * refreshers throw {@link tokenRefreshSupersededError} on it. Without `opts`
 * behaviour is unchanged.
 *
 * Returns "flagged" (written), "superseded" (refused, see above) or "error"
 * (the re-read or the write failed; logged).
 */
export async function markConnectionNeedsReconnect(
  connectionId: string,
  code: string,
  opts?: { expected?: { accessToken: string; refreshToken: string | null } },
): Promise<"flagged" | "superseded" | "error"> {
  try {
    // Dynamic import (matches googleTokens.ts / linkedinClient.ts): keeps
    // `@/lib/db` out of these platform-client modules' static import graph
    // (e.g. instagramClient.ts has no DB import at module load) so it's only
    // pulled in when a failure actually needs to be persisted.
    const { prisma } = await import("@/lib/db");

    const expected = opts?.expected;
    if (expected) {
      // Through the extended client: tokens come back decrypted, so they compare
      // with the plaintext ones the refresher used.
      const stored = await prisma.socialConnection.findUnique({
        where: { id: connectionId },
        select: { accessToken: true, refreshToken: true },
      });
      // R124-T: an access token that reads null could not be opened (the
      // column is never null): the call sent none, so its refusal proves
      // nothing, and the row already reads as needing a reconnect.
      if (
        !stored ||
        stored.accessToken === null ||
        stored.accessToken !== expected.accessToken ||
        stored.refreshToken !== expected.refreshToken
      ) {
        return "superseded";
      }
    }

    await prisma.socialConnection.update({
      where: { id: connectionId },
      data: {
        needsReconnect: true,
        lastRefreshErrorCode: code,
        refreshFailedAt: new Date(),
      },
    });
    return "flagged";
  } catch (updateError: unknown) {
    console.error(
      "[ConnectionHealth] Failed to mark connection needsReconnect",
      { connectionId, code, error: updateError },
    );
    return "error";
  }
}

/** The row a client used for a call: its id and the tokens that call sent. */
export type TokenSnapshot = { id: string; accessToken: string; refreshToken: string | null };

/**
 * Flag a connection after a refresh's TERMINAL failure, guarded by the tokens
 * that refresh used (`connection` is the row it read them from). Resolves when
 * the flag was written or could not be persisted (best-effort, like
 * {@link markConnectionNeedsReconnect}); throws
 * {@link tokenRefreshSupersededError} instead, writing nothing, when the stored
 * tokens already changed - the caller must not throw its reconnect error then,
 * because the connection is working.
 */
export async function flagTerminalRefreshFailure(
  connection: TokenSnapshot,
  code: string,
): Promise<void> {
  const result = await markConnectionNeedsReconnect(connection.id, code, {
    expected: { accessToken: connection.accessToken, refreshToken: connection.refreshToken },
  });
  if (result === "superseded") throw tokenRefreshSupersededError();
}

/**
 * 2026-11-02 scale audit (jobs, token refresh): flag a connection after an
 * ordinary API call was answered with a 401 (or Graph code 190), guarded by the
 * tokens THAT call sent. Another process may have refreshed the tokens, or the
 * user reconnected, after the client read its row; flagging then would mark a
 * working connection dead and email its owners.
 *
 * Returns "flagged" (written), "superseded" (the stored tokens differ: nothing
 * written, the caller throws {@link connectionTokenChangedError}) or "error" (the
 * re-read or the write failed, logged; the caller still throws its reconnect
 * error, as it did before the guard). Every `*Client.ts` flags through this or
 * {@link flagTerminalRefreshFailure}, never through markConnectionNeedsReconnect
 * directly.
 */
export async function flagRejectedToken(
  connection: TokenSnapshot,
  code: string,
): Promise<"flagged" | "superseded" | "error"> {
  return markConnectionNeedsReconnect(connection.id, code, {
    expected: { accessToken: connection.accessToken, refreshToken: connection.refreshToken },
  });
}

/**
 * Is a failed OAuth refresh TERMINAL (the grant is dead; only a reconnect can
 * fix it) as opposed to transient (retry later)? The one rule every refreshing
 * client (Google, LinkedIn, TikTok) uses before calling
 * {@link markConnectionNeedsReconnect} — a rate limit or provider outage must
 * never mark a working connection dead (2026-11-01 audit):
 *  - 429 / 5xx: transient, regardless of body.
 *  - `invalid_client`: OUR client id/secret is wrong — a deployment problem,
 *    not a dead grant; flagging would mark every user's connection dead.
 *    R100-I: the one rule is isAppCredentialsRefusal (lib/publishFailureText.ts);
 *    the refresher tells the operator and passes the code on as `oauthError`.
 *  - HTTP 400 / 401: terminal (e.g. `invalid_grant`: expired or revoked).
 *  - `invalid_grant` on any other non-5xx status (TikTok can send it with
 *    HTTP 200): terminal.
 *  - anything else (403, 404, ...): not flagged.
 * Network errors never reach this: there is no response to classify, and the
 * caller lets them propagate unflagged.
 */
export function isTerminalRefreshFailure(
  status: number,
  oauthError: string | undefined,
): boolean {
  if (isAppCredentialsRefusal(oauthError)) return false;
  if (status === 429 || status >= 500) return false;
  if (status === 400 || status === 401) return true;
  return oauthError === "invalid_grant";
}

/**
 * For a token refresh's defensive body read (`.catch(rethrowFetchTimeout)`): a
 * body that broke off reads as "", but one the request's limit ended
 * (fetchWithinLimit) stays FETCH_TIMEOUT. R47 platform L1: an answer that was
 * never read whole says nothing about the grant, so it never flags a
 * connection, and the caller's timeout handling (skip, try later) runs.
 */
export function rethrowFetchTimeout(error: unknown): string {
  if ((error as { code?: unknown } | null)?.code === FETCH_TIMEOUT_CODE) throw error;
  return "";
}

/**
 * The OAuth `error` code (RFC 6749 §5.2, e.g. `"invalid_grant"`) from a failed
 * token-endpoint response, or `undefined` when the body is not such JSON.
 * Reads a CLONE, so the caller can still consume the body (e.g. assertOk).
 */
export async function readOAuthErrorCode(response: Response): Promise<string | undefined> {
  const body = await response
    .clone()
    .text()
    .catch(rethrowFetchTimeout);
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === "string") return error;
    }
  } catch {
    // Not JSON (e.g. a proxy's HTML error page): no OAuth error code.
  }
  return undefined;
}

/** The code a Pinterest connection is flagged with (pinterestClient.ts uses it too). */
export const PINTEREST_RECONNECT_CODE = "PINTEREST_RECONNECT_REQUIRED";

/**
 * Was this Pinterest connection made in the other API mode than the current
 * one (lib/pinterestApi.ts; no `apiEnv` means live)? Its token works only where
 * it was issued, so it must be reconnected. The one rule for the client's check
 * before a call and for the daily sweep's flag.
 */
export function pinterestApiEnvDiffers(
  metadata: unknown,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return pinterestConnectionApiEnv(metadata) !== pinterestApiEnv(env);
}

/**
 * R73: the daily sweep flags every unflagged Pinterest connection made in the
 * other mode, so Settings, Create, the client page, Needs you and the digest
 * show Reconnect as soon as test mode is switched on or off, not when a post
 * first fails on it. No Pinterest call: the rule reads the saved metadata only.
 * One read (id and metadata, no token) and at most one write (the flag fields
 * only, as markConnectionNeedsReconnect writes them), limited to rows unchanged
 * since the read, so a reconnect in between is not flagged. Returns the count
 * flagged; the sweep's connection-notices pass emails their owners.
 */
export async function flagPinterestApiEnvMismatches(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const { prisma } = await import("@/lib/db");
  const readAt = new Date();
  const rows = await prisma.socialConnection.findMany({
    where: { platform: "pinterest", needsReconnect: false },
    select: { id: true, metadata: true },
  });
  const ids = rows.filter((row) => pinterestApiEnvDiffers(row.metadata, env)).map((row) => row.id);
  if (ids.length === 0) return 0;
  const flagged = await prisma.socialConnection.updateMany({
    where: { id: { in: ids }, needsReconnect: false, updatedAt: { lte: readAt } },
    data: { needsReconnect: true, lastRefreshErrorCode: PINTEREST_RECONNECT_CODE, refreshFailedAt: now },
  });
  return flagged.count;
}
