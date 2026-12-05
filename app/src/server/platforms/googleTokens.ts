import type { SocialConnection } from "@prisma/client";

import { assertOk } from "@/lib/assertOk";
import { DEFAULT_FETCH_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import { isAppCredentialsRefusal } from "@/lib/publishFailureText";
import { notifyOperatorAfterResponse, platformCredentialsNotice } from "@/server/notifications/operatorNotice";
import {
  flagTerminalRefreshFailure,
  isTerminalRefreshFailure,
  readOAuthErrorCode,
} from "./connectionHealth";
import { budgetedTimeout } from "./publishBudget";

// Server-only: touches prisma and Google OAuth client secrets.
//
// Consolidated Google OAuth token refresh. Replaces three byte-for-byte
// identical copies (youtubeClient.ts, googleBusinessProfileClient.ts,
// googleReviews.ts) that differed only in log prefix and the platform name
// embedded in error strings.
//
// PROGRAM-LEVEL HARD CONSTRAINT (pinned by googleTokens.test.ts):
// the database update writes ONLY `accessToken` and `expiresAt`. It must NEVER
// write `refreshToken` — Google does not always return a new refresh token on
// refresh, and overwriting the stored one would permanently break the account.

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/**
 * How early a Google access token is refreshed. R22/R23 (platform-clients L1,
 * client-journey L1): a token in its last minutes can die between the check and
 * Google's answer (a long review listing, a slow download), and the 401 then reads
 * "Reconnect" though the connection is fine.
 */
export const GOOGLE_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/**
 * True when the stored token expires within GOOGLE_TOKEN_EXPIRY_BUFFER_MS of the
 * real clock (never a time read earlier in a job run), or before `mustLastUntil`
 * (epoch ms) when that is later. No stored expiry means nothing to judge: false.
 * The caller refreshes through refreshConnectionToken (lock and single flight).
 */
export function googleTokenExpiresSoon(
  connection: { expiresAt: Date | null },
  mustLastUntil?: number,
): boolean {
  if (!connection.expiresAt) return false;
  const until = Math.max(Date.now() + GOOGLE_TOKEN_EXPIRY_BUFFER_MS, mustLastUntil ?? 0);
  return new Date(connection.expiresAt).getTime() <= until;
}

/**
 * The connection to read Google with: as stored, or refreshed first when its
 * token expires soon (googleTokenExpiresSoon). `refresh` is the caller's path
 * through refreshConnectionToken (lock and single flight).
 *
 * A refresh that fails while the stored token is still valid serves the request
 * with the stored token, and the failure is logged: refreshing early is a
 * precaution, so it never fails a request the stored token can still serve.
 * Only an expired (or expiry-unknown-and-due) token fails as before.
 */
export async function refreshGoogleTokenEarly<T extends { id: string; platform?: string; expiresAt: Date | null }>(
  connection: T,
  refresh: (connection: T) => Promise<T>,
  opts?: { mustLastUntil?: number },
): Promise<T> {
  if (!googleTokenExpiresSoon(connection, opts?.mustLastUntil)) return connection;
  try {
    return await refresh(connection);
  } catch (error) {
    const expiresAt = connection.expiresAt ? new Date(connection.expiresAt).getTime() : null;
    if (expiresAt === null || expiresAt <= Date.now()) throw error;
    // The error's code and status only; never a token.
    logger.warn("[GoogleTokens] Early token refresh failed; using the stored token until it expires", {
      connectionId: connection.id,
      platform: connection.platform,
      code: (error as { code?: unknown } | null)?.code,
      status: (error as { status?: unknown } | null)?.status,
      msLeft: expiresAt - Date.now(),
    });
    return connection;
  }
}

/**
 * Refresh the Google OAuth access token for a connection and persist the new
 * access token + expiry. Returns the updated {@link SocialConnection}.
 *
 * Throws (with `error.code` tags):
 * - `GOOGLE_NO_REFRESH_TOKEN` if the connection has no stored refresh token.
 * - `GOOGLE_MISSING_OAUTH_CREDENTIALS` if OAuth client env vars are absent.
 * - `GOOGLE_TOKEN_REFRESH_FAILED` if the token endpoint returns a non-2xx (via
 *   {@link assertOk}, carrying `status`; the upstream body is logged
 *   server-side but not surfaced). Only a TERMINAL failure (HTTP 400/401 such
 *   as invalid_grant — `isTerminalRefreshFailure`) also marks the connection
 *   `needsReconnect`; 429 / 5xx / invalid_client do not.
 * - `TOKEN_REFRESH_SUPERSEDED` instead of the two flagging errors above when
 *   the stored tokens no longer equal the ones this refresh used (another
 *   process refreshed, or the user reconnected): nothing is flagged
 *   (2026-11-01 scale audit, jobs, token refresh - connectionRefresh.ts).
 * Network errors propagate unchanged and never flag.
 *
 * Call it through `refreshConnectionToken` (connectionRefresh.ts), which
 * serializes refreshes per connection; this function itself takes no lock.
 *
 * `opts.deadline` (epoch ms, publishBudget.ts): 2026-11-01 scale audit (step
 * budget, Task 7) - a refresh that runs inside a platform step must not push the
 * step past its deadline, so the token request timeout is clamped to the time
 * left, and with under MIN_REQUEST_WINDOW_MS left it throws
 * `PUBLISH_TIME_BUDGET_EXCEEDED` BEFORE any request, write or reconnect flag.
 * Without a deadline the request keeps its 30 s default.
 */
export async function refreshGoogleToken(
  connection: SocialConnection,
  opts?: { deadline?: number },
): Promise<SocialConnection> {
  const refreshToken = connection.refreshToken;
  if (!refreshToken) {
    // Roadmap Phase 4: no refresh token to retry with is a terminal,
    // connection-specific signal — mark needsReconnect before throwing (see
    // connectionHealth.ts). Flag fields only; never touches accessToken/
    // refreshToken.
    logger.warn("[GoogleTokens] No refresh token available; marking connection for reconnect", {
      connectionId: connection.id,
      code: "GOOGLE_NO_REFRESH_TOKEN",
    });
    await flagTerminalRefreshFailure(connection, "GOOGLE_NO_REFRESH_TOKEN");
    const error = new Error(
      "No refresh token available for this Google connection",
    ) as Error & { code: string };
    error.code = "GOOGLE_NO_REFRESH_TOKEN";
    throw error;
  }

  const clientId = process.env.GOOGLE_GBP_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_GBP_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    // Deployment misconfiguration, not a per-connection failure — never
    // includes the (absent) client id/secret themselves, just that they're
    // missing.
    logger.error("[GoogleTokens] Missing Google OAuth credentials", {
      connectionId: connection.id,
      code: "GOOGLE_MISSING_OAUTH_CREDENTIALS",
    });
    const error = new Error(
      "Missing Google OAuth credentials",
    ) as Error & { code: string };
    error.code = "GOOGLE_MISSING_OAUTH_CREDENTIALS";
    throw error;
  }

  // Throws (before anything is sent) when the step budget is spent.
  const timeoutMs = budgetedTimeout(DEFAULT_FETCH_TIMEOUT_MS, opts?.deadline);

  logger.info("[GoogleTokens] Refreshing access token", {
    connectionId: connection.id,
  });

  // R47 platform L1: the limit covers the body too, so a stalled answer ends as
  // FETCH_TIMEOUT (nothing written or flagged) instead of hanging the caller.
  const response = await fetchWithinLimit(
    GOOGLE_TOKEN_ENDPOINT,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    },
    timeoutMs,
  );

  // Classify BEFORE assertOk consumes the body (readOAuthErrorCode reads a clone).
  const oauthError = response.ok ? undefined : await readOAuthErrorCode(response);
  const terminal = !response.ok && isTerminalRefreshFailure(response.status, oauthError);

  try {
    await assertOk(response, {
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
      prefix: "Failed to refresh Google access token",
    });
  } catch (error) {
    // F7: the OAuth code (e.g. "invalid_grant", "unauthorized_client"; never a
    // token) goes with the error, so the Reviews page can tell a dead grant
    // (reconnect) from the app's own client setup (googleReviews.ts reviewsErrorBody).
    if (oauthError) Object.assign(error as object, { oauthError });
    // Health H1: `assertOk` above already `console.error`s the raw upstream
    // status/body server-side (by design — see assertOk.ts), but WITHOUT a
    // connection id attached. That's precisely why an invalid_grant on one
    // user's reviews connection was hard to find in a shared log stream:
    // nothing tied the failure to a specific connection. These are the
    // structured, connection-correlated counterparts — connection id + the
    // sanitized error code only, never the tokens — and (via the logger) also
    // reach Sentry as filterable events once monitoring is enabled.
    const logContext = {
      connectionId: connection.id,
      platform: connection.platform,
      status: response.status,
      code: (error as Error & { code?: string }).code ?? "GOOGLE_TOKEN_REFRESH_FAILED",
      error,
    };
    if (!terminal) {
      // R100-I: invalid_client is our app's credentials: only the operator can fix it.
      if (isAppCredentialsRefusal(oauthError)) {
        await notifyOperatorAfterResponse(
          "platform-credentials",
          ...platformCredentialsNotice("Google", connection.platform, "GOOGLE_GBP_CLIENT_ID and GOOGLE_GBP_CLIENT_SECRET"),
        );
      }
      // 2026-11-01 audit: 429 / 5xx / invalid_client are NOT a dead grant —
      // rethrow the sanitized, status-carrying error unflagged (429/5xx stay
      // retryable in-step via withTransientRetries; the next run tries again).
      logger.warn("[GoogleTokens] Token refresh failed transiently; connection left healthy", logContext);
      throw error;
    }
    // Roadmap Phase 4: a terminal 400/401 (e.g. invalid_grant) is the real
    // "grant is dead" signal — mark needsReconnect before rethrowing (see
    // connectionHealth.ts). Flag fields only; never accessToken/refreshToken.
    logger.error("[GoogleTokens] Token refresh failed; marking connection for reconnect", logContext);
    await flagTerminalRefreshFailure(connection, "GOOGLE_TOKEN_REFRESH_FAILED");
    throw error;
  }

  const tokenData = (await response.json()) as {
    access_token: string;
    expires_in?: number;
    scope?: string;
    token_type: string;
  };

  // Guard: fall back to Google's standard 3600s access-token TTL if expires_in is missing/non-finite, rather than persisting an Invalid Date.
  const expiresInSeconds =
    typeof tokenData.expires_in === "number" && Number.isFinite(tokenData.expires_in)
      ? tokenData.expires_in
      : 3600;
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

  // Update accessToken + expiresAt and clear the reconnect-health flags — a
  // successful refresh means the connection works again, so a stale
  // needsReconnect from an earlier transient failure must not persist. Never
  // touch refreshToken. (See file header.)
  const { prisma } = await import("@/lib/db");
  const updated = await prisma.socialConnection.update({
    where: { id: connection.id },
    data: {
      accessToken: tokenData.access_token,
      expiresAt,
      needsReconnect: false,
      lastRefreshErrorCode: null,
      refreshFailedAt: null,
    },
  });

  logger.info("[GoogleTokens] Access token refreshed successfully", {
    connectionId: connection.id,
  });

  return updated;
}
