import { Platform, type Prisma } from "@prisma/client";

import { CONNECT_CALL_TIMEOUT_MS, FETCH_TIMEOUT_CODE, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";

/**
 * R115-G: one Google account, one live refresh token.
 *
 * Google keeps "a limit of 100 refresh tokens per Google Account per OAuth 2.0
 * client ID", and "creating a new refresh token automatically invalidates the
 * oldest refresh token without warning"
 * (developers.google.com/identity/protocols/oauth2). YouTube and Business
 * Profile sign in through the one client (GOOGLE_GBP_CLIENT_ID), and every
 * Connect asks prompt=consent, so each one mints a refresh token. One Google
 * login serving many client workspaces would pass 100 and Google would silently
 * end a live client's connection, then the next one on its Reconnect, and so on.
 *
 * So every Google connection records which Google account it is (the stable id
 * `sub` from Google's tokeninfo endpoint, which needs no scope beyond the ones
 * we ask: "sub: The authenticated principal, identified by their unique ID";
 * only `email` needs the email scope, docs.cloud.google.com/docs/authentication/
 * token-types), and when a new refresh token is saved, every other connection of
 * that account gets it too (shareGoogleToken). The tokens we discard are then
 * the only ones Google's limit can end.
 */

/** The metadata key holding the Google account id (tokeninfo `sub`). */
export const GOOGLE_ACCOUNT_ID_KEY = "googleAccountId";

export const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";

/** The platforms that sign in through the one Google client. */
export const GOOGLE_TOKEN_PLATFORMS: Platform[] = [Platform.youtube, Platform.google_business_profile];

/** What each Google platform's connection needs its token to grant (lib/oauthScopes.ts). */
const NEEDED_SCOPES: Partial<Record<Platform, readonly string[]>> = {
  [Platform.youtube]: YOUTUBE_SCOPES,
  [Platform.google_business_profile]: GOOGLE_BUSINESS_PROFILE_SCOPES,
};

function metadataObject(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...(metadata as Record<string, unknown>) } : {};
}

/** The Google account id a connection's metadata holds, or null when it was never read. */
export function googleAccountIdOf(metadata: unknown): string | null {
  const value = metadataObject(metadata)[GOOGLE_ACCOUNT_ID_KEY];
  return typeof value === "string" && value ? value : null;
}

/** The metadata with the account id set, or removed when the account is unknown. */
export function withGoogleAccountId(metadata: unknown, googleAccountId: string | null): Prisma.InputJsonValue {
  const fields = metadataObject(metadata);
  if (googleAccountId) fields[GOOGLE_ACCOUNT_ID_KEY] = googleAccountId;
  else delete fields[GOOGLE_ACCOUNT_ID_KEY];
  return fields as Prisma.InputJsonValue;
}

/** The granted scopes as stored (an array) or as Google sends them (space-separated). */
function scopeList(scopes: unknown): string[] {
  if (Array.isArray(scopes)) return scopes.filter((scope): scope is string => typeof scope === "string");
  if (typeof scopes === "string") return scopes.split(" ").filter(Boolean);
  return [];
}

/**
 * Whether a token with these granted scopes can serve a connection of
 * `platform`. Unknown scopes cover nothing, so such a token is never shared.
 */
export function googleTokenCovers(platform: Platform, scopes: unknown): boolean {
  const needed = NEEDED_SCOPES[platform];
  if (!needed) return false;
  const granted = new Set(scopeList(scopes));
  return needed.every((scope) => granted.has(scope));
}

/**
 * The Google account id behind an access token, from Google's tokeninfo
 * endpoint, or null when Google gives none (refused, no answer, no `sub`).
 * Null is logged once here (status or error kind only; never the token or the
 * address, which holds it) and the caller carries on without sharing.
 */
export async function readGoogleAccountId(accessToken: string, timeoutMs: number = CONNECT_CALL_TIMEOUT_MS): Promise<string | null> {
  const url = new URL(GOOGLE_TOKENINFO_URL);
  url.searchParams.set("access_token", accessToken);
  try {
    const response = await fetchWithinLimit(url, undefined, timeoutMs);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      logger.warn("[GoogleAccount] Google did not say which account the token is for", { status: response.status });
      return null;
    }
    const body = (await response.json()) as { sub?: unknown };
    if (typeof body.sub === "string" && body.sub) return body.sub;
    logger.warn("[GoogleAccount] Google did not say which account the token is for", { status: response.status, noSub: true });
    return null;
  } catch (error) {
    // Only whether our time limit ended it: the error itself could quote the address.
    logger.warn("[GoogleAccount] Google did not say which account the token is for", {
      timedOut: (error as { code?: unknown } | null)?.code === FETCH_TIMEOUT_CODE,
    });
    return null;
  }
}

type SiblingWriter = { socialConnection: Pick<Prisma.TransactionClient["socialConnection"], "updateMany"> };

export interface SharedGoogleToken {
  googleAccountId: string;
  /** The connection the token was just saved on. */
  fromId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
  /** The scopes Google granted with the token. */
  scopes: unknown;
}

/**
 * Inside the transaction that saves a new Google refresh token: every other
 * connection of the same Google account (any workspace, YouTube or Business
 * Profile, owner-made or link-made) gets the same tokens, when they cover what
 * that connection needs. One whose needs they don't cover keeps its own token:
 * that happens when Google's answer lists no scopes, or the person took the
 * other platform's permission away at Google before this sign-in. Returns how
 * many connections were given the token.
 */
export async function shareGoogleToken(tx: SiblingWriter, token: SharedGoogleToken): Promise<number> {
  const platforms = GOOGLE_TOKEN_PLATFORMS.filter((platform) => googleTokenCovers(platform, token.scopes));
  if (platforms.length === 0) return 0;
  const { count } = await tx.socialConnection.updateMany({
    where: {
      id: { not: token.fromId },
      platform: { in: platforms },
      metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: token.googleAccountId },
    },
    data: {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt,
      scopes: scopeList(token.scopes),
    },
  });
  if (count > 0) logger.info("[GoogleAccount] Gave the newest Google sign-in to the account's other connections", { connectionId: token.fromId, count });
  return count;
}
