import type { Prisma, PrismaClient, SocialConnection } from "@prisma/client";

import { assertOk } from "@/lib/assertOk";
import { DEFAULT_FETCH_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import { isAppCredentialsRefusal } from "@/lib/publishFailureText";
import { notifyOperatorAfterResponse, platformCredentialsNotice } from "@/server/notifications/operatorNotice";
import {
  flagTerminalRefreshFailure,
  isTerminalRefreshFailure,
  readOAuthErrorCode,
  tokenRefreshSupersededError,
} from "./connectionHealth";
import {
  GOOGLE_ACCOUNT_ID_KEY,
  GOOGLE_ACCOUNT_ID_TIMEOUT_MS,
  GOOGLE_ACCOUNT_TAG_KEY,
  GOOGLE_TOKEN_PLATFORMS,
  googleTokenCovers,
  googleRowsStillWhere,
  googleTokenTag,
  lookupGoogleAccountId,
  readGoogleAccountId,
  retagGoogleRows,
  shareGoogleToken,
  workspacesSharingAnOwner,
  trustedGoogleAccountId,
  withGoogleAccountId,
} from "./googleAccount";
import { budgetedTimeout, MIN_REQUEST_WINDOW_MS, remainingMs } from "./publishBudget";

// Server-only: touches prisma and Google OAuth client secrets.
//
// Consolidated Google OAuth token refresh. Replaces three byte-for-byte
// identical copies (youtubeClient.ts, googleBusinessProfileClient.ts,
// googleReviews.ts) that differed only in log prefix and the platform name
// embedded in error strings.
//
// PROGRAM-LEVEL HARD CONSTRAINT (pinned by googleTokens.test.ts):
// the database update writes `accessToken` and `expiresAt`, and `refreshToken`
// ONLY when Google's answer carries one — Google does not always return a new
// refresh token on refresh, and overwriting the stored one with nothing would
// permanently break the account.
//
// R115-G (googleAccount.ts): one Google account keeps one live refresh token.
// A refresh token Google returns goes to the account's other connections too; a
// connection's Google account id is filled the first time it refreshes; and an
// invalid_grant is tried once more with a newer token another connection of
// the same account holds before the connection is flagged.

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

interface GoogleTokenAnswer {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type: string;
}

/** POST a refresh token to Google's token endpoint (bounded headers and body). */
function requestAccessToken(
  refreshToken: string,
  client: { clientId: string; clientSecret: string },
  timeoutMs: number,
): Promise<Response> {
  // R47 platform L1: the limit covers the body too, so a stalled answer ends as
  // FETCH_TIMEOUT (nothing written or flagged) instead of hanging the caller.
  return fetchWithinLimit(
    GOOGLE_TOKEN_ENDPOINT,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    },
    timeoutMs,
  );
}

/** When the access token in Google's answer ends. */
function expiryOf(tokenData: GoogleTokenAnswer): Date {
  // Guard: fall back to Google's standard 3600s access-token TTL if expires_in is missing/non-finite, rather than persisting an Invalid Date.
  const expiresInSeconds =
    typeof tokenData.expires_in === "number" && Number.isFinite(tokenData.expires_in)
      ? tokenData.expires_in
      : 3600;
  return new Date(Date.now() + expiresInSeconds * 1000);
}

/**
 * R115-G: a connection whose Google account id is unknown (saved before it was
 * recorded, or written back stale: googleAccount.ts) gets it now, with one
 * tokeninfo call on the token just refreshed. Inside a step it runs only when
 * the step keeps MIN_REQUEST_WINDOW_MS for its next request after it. A JSON
 * merge in the database, written only while the row is still the one just
 * refreshed (its updatedAt): a metadata write or a relink to another Google
 * account meanwhile skips it, and a later refresh tries again. Best effort:
 * nothing here fails the refresh (readGoogleAccountId logs a miss).
 */
async function fillGoogleAccountId(
  prisma: PrismaClient,
  refreshed: SocialConnection,
  accessToken: string,
  deadline: number | undefined,
): Promise<void> {
  if (!refreshed.refreshToken) return;
  if (deadline !== undefined && remainingMs(deadline) < GOOGLE_ACCOUNT_ID_TIMEOUT_MS + MIN_REQUEST_WINDOW_MS) return;
  const googleAccountId = await readGoogleAccountId(accessToken, GOOGLE_ACCOUNT_ID_TIMEOUT_MS);
  if (!googleAccountId) return;
  try {
    await prisma.$executeRaw`UPDATE "SocialConnection" SET "metadata" = (CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" ELSE '{}'::jsonb END) || jsonb_build_object(${GOOGLE_ACCOUNT_ID_KEY}::text, ${googleAccountId}::text, ${GOOGLE_ACCOUNT_TAG_KEY}::text, ${googleTokenTag(refreshed.refreshToken)}::text) WHERE "id" = ${refreshed.id} AND "updatedAt" = ${refreshed.updatedAt} AND ("metadata" IS NULL OR jsonb_typeof("metadata") IN ('object', 'null'))`;
  } catch (error) {
    logger.warn("[GoogleTokens] Could not keep the connection's Google account id; a later refresh tries again", {
      connectionId: refreshed.id,
      prismaCode: (error as { code?: unknown } | null)?.code,
    });
  }
}

/**
 * R115-G: Google said invalid_grant. When another live connection of the same
 * Google account (both ids trusted: googleAccount.ts) holds a different refresh
 * token that covers what this one needs (the newest such row first), that
 * token is tried once. Google's tokeninfo must then name this connection's
 * account for the new access token, and the row must still be the one read
 * under the lock (its updatedAt), before it is saved with that token,
 * unflagged.
 *
 * Returns null, and the caller flags as before, only when there is no such
 * token, Google refuses it (400/401: the other connection is left alone), or
 * tokeninfo names another account or definitely none (a 4xx, or a 200 without
 * `sub`). Anything that means the try did not run is rethrown unflagged: no
 * answer in time (FETCH_TIMEOUT), Google busy (429, 5xx:
 * GOOGLE_TOKEN_REFRESH_FAILED with its status; tokeninfo the same, as 503),
 * the step's time spent (PUBLISH_TIME_BUDGET_EXCEEDED). Throws TOKEN_REFRESH_SUPERSEDED,
 * writing nothing, when the row changed meanwhile (a Reconnect, a relink).
 */
async function refreshWithAccountToken(
  connection: SocialConnection,
  client: { clientId: string; clientSecret: string },
  deadline: number | undefined,
): Promise<SocialConnection | null> {
  const googleAccountId = trustedGoogleAccountId(connection);
  if (!googleAccountId) return null;
  const { prisma } = await import("@/lib/db");
  let others: Array<{ id: string; refreshToken: string | null; scopes: Prisma.JsonValue; metadata: Prisma.JsonValue; workspaceId: string }>;
  try {
    others = await prisma.socialConnection.findMany({
      where: {
        id: { not: connection.id },
        platform: { in: GOOGLE_TOKEN_PLATFORMS },
        needsReconnect: false,
        metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: googleAccountId },
      },
      orderBy: { updatedAt: "desc" },
      select: { id: true, refreshToken: true, scopes: true, metadata: true, workspaceId: true },
    });
    // Red team 2026-12-24: only a workspace with an owner in common, never an
    // unrelated customer's sign-in of the same Google account.
    if (others.length > 0) {
      const sameOwner = await workspacesSharingAnOwner(prisma, connection.workspaceId, others.map((row) => row.workspaceId));
      others = others.filter((row) => sameOwner.has(row.workspaceId));
    }
  } catch (error) {
    logger.warn("[GoogleTokens] Could not look for the Google account's newer sign-in", {
      connectionId: connection.id,
      prismaCode: (error as { code?: unknown } | null)?.code,
    });
    return null;
  }
  const other = others.find(
    (row) =>
      trustedGoogleAccountId(row) === googleAccountId &&
      row.refreshToken !== connection.refreshToken &&
      googleTokenCovers(connection.platform, row.scopes),
  );
  const donorToken = other?.refreshToken;
  if (!other || !donorToken) return null;
  const ids = { connectionId: connection.id, otherConnectionId: other.id };
  // Trusted above, so it has a refresh token.
  const ownRow = { id: connection.id, tag: googleTokenTag(connection.refreshToken as string) };

  const response = await requestAccessToken(donorToken, client, budgetedTimeout(DEFAULT_FETCH_TIMEOUT_MS, deadline));
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      logger.warn("[GoogleTokens] The Google account's newer sign-in was refused too", { ...ids, status: response.status });
      return null;
    }
    logger.warn("[GoogleTokens] Google did not answer the newer sign-in's refresh; not flagged, a later run tries again", {
      ...ids,
      status: response.status,
    });
    await assertOk(response, { code: "GOOGLE_TOKEN_REFRESH_FAILED", prefix: "Failed to refresh Google access token" });
  }
  const tokenData = (await response.json()) as GoogleTokenAnswer;

  const signedIn = await lookupGoogleAccountId(tokenData.access_token, budgetedTimeout(GOOGLE_ACCOUNT_ID_TIMEOUT_MS, deadline));
  if (signedIn.kind === "unavailable") {
    // No usable answer this time (timeout, network, 429, 5xx): no proof
    // either way, so nothing is flagged; a later refresh tries again.
    // Transient, as a 503 from the token endpoint.
    logger.warn("[GoogleTokens] Google did not confirm the newer sign-in's account; not used, not flagged", ids);
    throw Object.assign(new Error("Google did not confirm the account of this connection's newer sign-in. Try again later."), {
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
      status: 503,
    });
  }
  if (signedIn.kind === "none" || signedIn.id !== googleAccountId) {
    // Another account, or Google definitely names none: the donor is refused
    // and the connection is flagged as before.
    logger.warn("[GoogleTokens] The newer sign-in is not confirmed as this Google account; not used", {
      ...ids,
      noAccount: signedIn.kind === "none",
    });
    return null;
  }

  const data = {
    accessToken: tokenData.access_token,
    refreshToken: donorToken,
    scopes: other.scopes as Prisma.InputJsonValue,
    expiresAt: expiryOf(tokenData),
    needsReconnect: false,
    lastRefreshErrorCode: null,
    refreshFailedAt: null,
  };
  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.socialConnection.updateMany({
      where: { id: connection.id, updatedAt: connection.updatedAt },
      data,
    });
    if (count !== 1) throw tokenRefreshSupersededError();
    await retagGoogleRows(tx, googleAccountId, [ownRow], donorToken);
    return {
      ...connection,
      ...data,
      scopes: other.scopes,
      metadata: withGoogleAccountId(connection.metadata, googleAccountId, donorToken),
    } as SocialConnection;
  });
  logger.info("[GoogleTokens] Refreshed with the Google account's newer sign-in instead of asking to reconnect", ids);
  return updated;
}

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

  const response = await requestAccessToken(refreshToken, { clientId, clientSecret }, timeoutMs);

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
    // R115-G: this token may only have been pushed out by a newer sign-in of
    // the same Google account (Google's 100-token limit); that one serves.
    if (oauthError === "invalid_grant") {
      const recovered = await refreshWithAccountToken(connection, { clientId, clientSecret }, opts?.deadline);
      if (recovered) return recovered;
    }
    // Roadmap Phase 4: a terminal 400/401 (e.g. invalid_grant) is the real
    // "grant is dead" signal — mark needsReconnect before rethrowing (see
    // connectionHealth.ts). Flag fields only; never accessToken/refreshToken.
    logger.error("[GoogleTokens] Token refresh failed; marking connection for reconnect", logContext);
    await flagTerminalRefreshFailure(connection, "GOOGLE_TOKEN_REFRESH_FAILED");
    throw error;
  }

  const tokenData = (await response.json()) as GoogleTokenAnswer;
  const expiresAt = expiryOf(tokenData);
  const newRefreshToken = typeof tokenData.refresh_token === "string" && tokenData.refresh_token ? tokenData.refresh_token : null;
  const googleAccountId = trustedGoogleAccountId(connection);

  // Update accessToken + expiresAt and clear the reconnect-health flags — a
  // successful refresh means the connection works again, so a stale
  // needsReconnect from an earlier transient failure must not persist. The
  // refresh token only when Google sent one (see file header).
  const data = {
    accessToken: tokenData.access_token,
    expiresAt,
    needsReconnect: false,
    lastRefreshErrorCode: null,
    refreshFailedAt: null,
    ...(newRefreshToken
      ? { refreshToken: newRefreshToken, ...(tokenData.scope ? { scopes: tokenData.scope.split(" ") } : {}) }
      : {}),
  };
  const { prisma } = await import("@/lib/db");
  const updated =
    newRefreshToken && googleAccountId
      ? await prisma.$transaction(async (tx) => {
          // R115-G fix round 2: written only while this row is still this
          // Google account's with the token it was read with (a relink
          // meanwhile: superseded, nothing written or shared).
          const ownRow = { id: connection.id, tag: googleTokenTag(connection.refreshToken as string) };
          const { count } = await tx.socialConnection.updateMany({ where: googleRowsStillWhere(googleAccountId, [ownRow]), data });
          if (count !== 1) throw tokenRefreshSupersededError();
          // This row's id stays trusted with its new token.
          await retagGoogleRows(tx, googleAccountId, [ownRow], newRefreshToken);
          await shareGoogleToken(tx, {
            googleAccountId,
            fromId: connection.id,
            workspaceId: connection.workspaceId,
            accessToken: tokenData.access_token,
            refreshToken: newRefreshToken,
            expiresAt,
            scopes: tokenData.scope,
          });
          return {
            ...connection,
            ...data,
            metadata: withGoogleAccountId(connection.metadata, googleAccountId, newRefreshToken),
          } as SocialConnection;
        })
      : await prisma.socialConnection.update({ where: { id: connection.id }, data });

  if (!googleAccountId) await fillGoogleAccountId(prisma, updated, tokenData.access_token, opts?.deadline);

  logger.info("[GoogleTokens] Access token refreshed successfully", {
    connectionId: connection.id,
  });

  return updated;
}
