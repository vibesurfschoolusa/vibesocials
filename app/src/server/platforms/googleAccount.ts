import { createHash } from "crypto";

import { Platform, type Prisma } from "@prisma/client";

import { FETCH_TIMEOUT_CODE, fetchWithinLimit } from "@/lib/fetchWithTimeout";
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
 * `sub` from Google's tokeninfo endpoint; Google gives it only for a sign-in
 * that includes openid, seen live on 6 Dec 2026 although its token-types page
 * suggests otherwise, so every sign-in asks for GOOGLE_ACCOUNT_ID_SCOPE in
 * lib/oauthScopes.ts), and when a new refresh token is saved, every other connection of
 * that account gets it too (shareGoogleToken). The tokens we discard are then
 * the only ones Google's limit can end.
 *
 * R115-G fix 1: the id sits in the metadata, which several writers (the chosen
 * location, watched locations, the review link, the location and channel
 * titles) read and write back whole. One that read the metadata before a
 * relink to another Google account writes the old id back. So the id is kept
 * with a short fingerprint of the refresh token it was read for (the tag), and
 * it is trusted only while the row still holds that token
 * (trustedGoogleAccountId): an id written back stale is simply unknown, never
 * used to give a token to the row or to take one from it, and it is read again
 * at the row's next refresh.
 */

/** The metadata key holding the Google account id (tokeninfo `sub`). */
export const GOOGLE_ACCOUNT_ID_KEY = "googleAccountId";

/** The metadata key holding the tag of the refresh token the id was read for (googleTokenTag). */
export const GOOGLE_ACCOUNT_TAG_KEY = "googleAccountTokenTag";

/** How long a tokeninfo call may take, at connect and in a refresh. */
export const GOOGLE_ACCOUNT_ID_TIMEOUT_MS = 5_000;

/**
 * The reconnect codes that mean only "this token no longer works"
 * (googleTokens.ts, the YouTube and Business Profile clients' 401, and the
 * reads' refused token, googleFailure.ts GOOGLE_REJECTED_TOKEN_CODE): a
 * covering token from the same Google account cures them, so a share clears them.
 */
export const TOKEN_ONLY_RECONNECT_CODES = [
  "GOOGLE_TOKEN_REFRESH_FAILED",
  "GOOGLE_NO_REFRESH_TOKEN",
  "YOUTUBE_RECONNECT_REQUIRED",
  "GBP_RECONNECT_REQUIRED",
  "GOOGLE_API_TOKEN_REJECTED",
] as const;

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

/**
 * A short one-way fingerprint of a refresh token (16 hex digits of its
 * SHA-256): enough to tell two tokens apart, never enough to rebuild one.
 */
export function googleTokenTag(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex").slice(0, 16);
}

/**
 * The Google account id a connection's metadata names, trusted or not. Only
 * for the cautious revoke rule (a stale id there only skips a revoke).
 */
export function googleAccountIdOf(metadata: unknown): string | null {
  const value = metadataObject(metadata)[GOOGLE_ACCOUNT_ID_KEY];
  return typeof value === "string" && value ? value : null;
}

/**
 * The Google account id, only while the row still holds the refresh token it
 * was read for (its tag matches); null when never read, or written back stale.
 */
export function trustedGoogleAccountId(row: { metadata: unknown; refreshToken: string | null }): string | null {
  const googleAccountId = googleAccountIdOf(row.metadata);
  const tag = metadataObject(row.metadata)[GOOGLE_ACCOUNT_TAG_KEY];
  if (!googleAccountId || !row.refreshToken || typeof tag !== "string") return null;
  return tag === googleTokenTag(row.refreshToken) ? googleAccountId : null;
}

/**
 * The metadata with the account id and its refresh token's tag set (no tag
 * without a refresh token), or both removed when the account is unknown.
 */
export function withGoogleAccountId(metadata: unknown, googleAccountId: string | null, refreshToken: string | null): Prisma.InputJsonValue {
  const fields = metadataObject(metadata);
  delete fields[GOOGLE_ACCOUNT_TAG_KEY];
  if (googleAccountId) {
    fields[GOOGLE_ACCOUNT_ID_KEY] = googleAccountId;
    if (refreshToken) fields[GOOGLE_ACCOUNT_TAG_KEY] = googleTokenTag(refreshToken);
  } else {
    delete fields[GOOGLE_ACCOUNT_ID_KEY];
  }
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
 * What Google's tokeninfo endpoint says about an access token:
 *  - `id`: the account's stable id (`sub`);
 *  - `none`: Google answered and definitely gave no id (a 4xx other than 429,
 *    or a 200 without `sub`);
 *  - `unavailable`: no usable answer this time (timeout, network, 429, 5xx).
 * A miss is logged once here (status or whether our time limit ended it;
 * never the token or the address, which holds it).
 */
export type GoogleAccountLookup = { kind: "id"; id: string } | { kind: "none" } | { kind: "unavailable" };

export async function lookupGoogleAccountId(
  accessToken: string,
  timeoutMs: number = GOOGLE_ACCOUNT_ID_TIMEOUT_MS,
): Promise<GoogleAccountLookup> {
  const url = new URL(GOOGLE_TOKENINFO_URL);
  url.searchParams.set("access_token", accessToken);
  try {
    const response = await fetchWithinLimit(url, undefined, timeoutMs);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      logger.warn("[GoogleAccount] Google did not say which account the token is for", { status: response.status });
      const transient = response.status === 429 || response.status >= 500;
      return transient ? { kind: "unavailable" } : { kind: "none" };
    }
    const body = (await response.json()) as { sub?: unknown };
    if (typeof body.sub === "string" && body.sub) return { kind: "id", id: body.sub };
    logger.warn("[GoogleAccount] Google did not say which account the token is for", { status: response.status, noSub: true });
    return { kind: "none" };
  } catch (error) {
    // Only whether our time limit ended it: the error itself could quote the address.
    logger.warn("[GoogleAccount] Google did not say which account the token is for", {
      timedOut: (error as { code?: unknown } | null)?.code === FETCH_TIMEOUT_CODE,
    });
    return { kind: "unavailable" };
  }
}

/**
 * The Google account id behind an access token, or null when Google gives
 * none, for whatever reason (lookupGoogleAccountId); the caller carries on
 * without sharing (a connect still succeeds).
 */
export async function readGoogleAccountId(accessToken: string, timeoutMs: number = GOOGLE_ACCOUNT_ID_TIMEOUT_MS): Promise<string | null> {
  const lookup = await lookupGoogleAccountId(accessToken, timeoutMs);
  return lookup.kind === "id" ? lookup.id : null;
}

type ShareClient = {
  socialConnection: Pick<Prisma.TransactionClient["socialConnection"], "findMany" | "updateMany">;
  workspaceMember: Pick<Prisma.TransactionClient["workspaceMember"], "findMany">;
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
};

/**
 * Red team 2026-12-24: a Google sign-in is shared only between workspaces that
 * have an owner in common (one person's own workspaces, or the client
 * workspaces an operator made under their own login). Customers are separate
 * people now, so one who once held another's Google connection (a former
 * agency, or a client lured into connecting on their /c link) never gets that
 * person's later sign-in. Returns `workspaceId` itself plus every candidate
 * with one of its owners as an owner.
 */
export async function workspacesSharingAnOwner(
  client: { workspaceMember: Pick<Prisma.TransactionClient["workspaceMember"], "findMany"> },
  workspaceId: string,
  candidates: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set([workspaceId, ...candidates])];
  const owners = await client.workspaceMember.findMany({
    where: { workspaceId: { in: ids }, role: "owner" },
    select: { workspaceId: true, userId: true },
  });
  const ownersHere = new Set(owners.filter((owner) => owner.workspaceId === workspaceId).map((owner) => owner.userId));
  const shared = new Set<string>([workspaceId]);
  for (const owner of owners) if (ownersHere.has(owner.userId)) shared.add(owner.workspaceId);
  return shared;
}

export interface SharedGoogleToken {
  googleAccountId: string;
  /** The connection the token was just saved on. */
  fromId: string;
  /** That connection's workspace: only workspaces sharing an owner with it get the token. */
  workspaceId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
  /** The scopes Google granted with the token. */
  scopes: unknown;
}

/** A row as it was read: its id and the tag of the refresh token it held then. */
export interface ReadGoogleRow {
  id: string;
  tag: string;
}

/**
 * R115-G fix round 2: the rows `rows` still are, at the moment of the write:
 * still `googleAccountId`'s, and each still with the tag it was read with.
 * Postgres checks a WHERE again on the current row version when it takes the
 * row's lock (read committed), so one statement with this guard never writes
 * to a row that was relinked to another Google account after it was read.
 */
export function googleRowsStillWhere(googleAccountId: string, rows: ReadGoogleRow[]): Prisma.SocialConnectionWhereInput {
  return {
    AND: [
      { metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: googleAccountId } },
      { OR: rows.map((row) => ({ id: row.id, metadata: { path: [GOOGLE_ACCOUNT_TAG_KEY], equals: row.tag } })) },
    ],
  };
}

/**
 * Set the tag of `refreshToken` on these rows, in one statement guarded as
 * googleRowsStillWhere (the account id and each row's tag as read), merged
 * into their metadata in the database (no read-modify-write; @updatedAt is
 * left alone). Run it after the guarded token write, in the same transaction.
 */
export async function retagGoogleRows(
  client: Pick<ShareClient, "$executeRaw">,
  googleAccountId: string,
  rows: ReadGoogleRow[],
  refreshToken: string,
): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((row) => row.id);
  const tags = rows.map((row) => row.tag);
  await client.$executeRaw`UPDATE "SocialConnection" SET "metadata" = "metadata" || jsonb_build_object(${GOOGLE_ACCOUNT_TAG_KEY}::text, ${googleTokenTag(refreshToken)}::text) WHERE "metadata"->>${GOOGLE_ACCOUNT_ID_KEY}::text = ${googleAccountId} AND ("id", "metadata"->>${GOOGLE_ACCOUNT_TAG_KEY}::text) IN (SELECT * FROM unnest(${ids}::text[], ${tags}::text[]))`;
}

/**
 * Inside the transaction that saves a new Google refresh token: every other
 * connection of the same Google account (in any workspace sharing an owner
 * with this one: workspacesSharingAnOwner, red team 2026-12-24; YouTube or Business
 * Profile, owner-made or link-made) whose id is trusted gets the same tokens
 * and their tag, when they cover what that connection needs. One whose needs
 * they don't cover keeps its own token: that happens when Google's answer
 * lists no scopes, or the new sign-in lacks the other platform's permission.
 * Each write is one statement guarded by googleRowsStillWhere, so a row
 * relinked to another account after the read is not touched. A recipient
 * flagged for reconnect only because its token stopped working
 * (TOKEN_ONLY_RECONNECT_CODES) is cleared; any other flag stays. Returns how
 * many connections were given the token.
 */
export async function shareGoogleToken(tx: ShareClient, token: SharedGoogleToken): Promise<number> {
  const platforms = GOOGLE_TOKEN_PLATFORMS.filter((platform) => googleTokenCovers(platform, token.scopes));
  if (platforms.length === 0) return 0;
  const found = await tx.socialConnection.findMany({
    where: {
      id: { not: token.fromId },
      platform: { in: platforms },
      metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: token.googleAccountId },
    },
    select: { id: true, refreshToken: true, metadata: true, workspaceId: true },
  });
  const trusted = found.filter((row) => trustedGoogleAccountId(row) === token.googleAccountId);
  if (trusted.length === 0) return 0;
  const sameOwner = await workspacesSharingAnOwner(tx, token.workspaceId, trusted.map((row) => row.workspaceId));
  const rows: ReadGoogleRow[] = trusted
    .filter((row) => sameOwner.has(row.workspaceId))
    .map((row) => ({ id: row.id, tag: googleTokenTag(row.refreshToken as string) }));
  if (rows.length === 0) return 0;
  const { count } = await tx.socialConnection.updateMany({
    where: googleRowsStillWhere(token.googleAccountId, rows),
    data: {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt,
      scopes: scopeList(token.scopes),
    },
  });
  if (count === 0) return 0;
  await retagGoogleRows(tx, token.googleAccountId, rows, token.refreshToken);
  // Its own write: a flag is never set or cleared in a token write (schema
  // note). Only the rows that took the token (they now carry its tag).
  await tx.socialConnection.updateMany({
    where: {
      id: { in: rows.map((row) => row.id) },
      metadata: { path: [GOOGLE_ACCOUNT_TAG_KEY], equals: googleTokenTag(token.refreshToken) },
      AND: [{ metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: token.googleAccountId } }],
      needsReconnect: true,
      lastRefreshErrorCode: { in: [...TOKEN_ONLY_RECONNECT_CODES] },
    },
    data: { needsReconnect: false, lastRefreshErrorCode: null, refreshFailedAt: null },
  });
  logger.info("[GoogleAccount] Gave the newest Google sign-in to the account's other connections", { connectionId: token.fromId, count });
  return count;
}
