import { Platform, Prisma } from "@prisma/client";

import { toConnectionSummary } from "@/lib/connectionSummary";
import { prisma } from "@/lib/db";
import { CONNECT_CALL_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import { connectedAccountName } from "@/lib/differentAccount";
import { platformLabel } from "@/lib/platforms";
import { keptRefreshEnd } from "@/lib/refreshExpiry";
import { META_GRAPH_BASE_URL } from "@/lib/metaGraph";
import { LINKEDIN_SCOPES } from "@/lib/oauthScopes";
import type { PinterestApiEnv, PinterestBoard } from "@/lib/pinterestApi";
import type { PinterestAccount } from "@/server/connections/pinterestAccount";
import { googleErrorFields, googleFailureKind, isGoogleScopeRefusal, type GoogleFailureKind } from "@/server/googleFailure";
import { exactStoreCodeMatches, readGbpLocations, storeCodeFilter } from "@/server/platforms/gbpLocation";
import {
  GOOGLE_TOKEN_PLATFORMS,
  googleAccountIdOf,
  shareGoogleToken,
  withGoogleAccountId,
  type SharedGoogleToken,
} from "@/server/platforms/googleAccount";
import { readGoogleErrorBody } from "@/server/platforms/rateLimited";

/**
 * Saving the account a user chose to connect (2026-11-09).
 *
 * The Facebook Page, Instagram and LinkedIn OAuth callbacks connect straight
 * away when the user manages exactly one account. When they manage several,
 * the callback parks them in a PendingConnection and the user picks one in
 * Settings (POST /api/connections/pending/[id]). Both paths save through the
 * functions below, so a chosen account is stored exactly like a lone one.
 *
 * Tokens are passed in plaintext: lib/db.ts seals accessToken/refreshToken on
 * every SocialConnection write.
 */

/**
 * Roadmap Phase 4: a successful (re)connect clears the flag a prior
 * refresh/COR-5 reconnect-required failure set (see
 * server/platforms/connectionHealth.ts); a fresh connect starts healthy.
 */
const HEALTHY = {
  needsReconnect: false,
  lastRefreshErrorCode: null,
  refreshFailedAt: null,
} as const;

interface ConnectionOwner {
  userId: string;
  workspaceId: string;
  /** R101: this sign-in came through a client's connect link (the mark, VIA_CONNECT_LINK_KEY). */
  viaConnectLink?: boolean;
}

/**
 * What a connection posts as, compared when a sign-in comes back for a
 * platform the workspace already has (R6 review low 1). Null when it can't be
 * told, and then the save is not refused on it.
 *  - LinkedIn: the company page posts go to (`metadata.organizations[0]`),
 *    not the member who signed in.
 *  - YouTube: the channel id (`accountIdentifier` is the channel's title).
 *  - Pinterest: the account id (`metadata.accountId`, stable; a username can
 *    change); a row saved before it was kept has the username only.
 *  - Google Business Profile: none. Its token names no account (only
 *    business.manage is asked), so the chosen location decides (gbpVerdict).
 *  - Every other platform: the stored account or page id.
 */
export function connectionAccountKey(row: { platform: Platform; accountIdentifier: string; metadata: unknown }): string | null {
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  if (row.platform === Platform.linkedin) {
    const organizations = Array.isArray(metadata.organizations) ? metadata.organizations : [];
    const id = (organizations[0] as { id?: unknown } | undefined)?.id;
    return id === undefined || id === null || id === "" ? null : String(id);
  }
  if (row.platform === Platform.youtube && typeof metadata.channelId === "string" && metadata.channelId) {
    return metadata.channelId;
  }
  if (row.platform === Platform.pinterest && typeof metadata.accountId === "string" && metadata.accountId) {
    return metadata.accountId;
  }
  if (row.platform === Platform.google_business_profile) return null;
  return row.accountIdentifier || null;
}

/**
 * R101: the metadata key a connection made through a client's connect link
 * carries. Such a connection is saved in the link creator's name, but the
 * account signed in to is the client's (revokeAtPlatform.ts reads it). Every
 * save sets it from how that sign-in came: a later Reconnect or Switch by an
 * owner drops it. A connection saved before R101 has no key.
 */
export const VIA_CONNECT_LINK_KEY = "viaConnectLink";

export function madeThroughConnectLink(metadata: unknown): boolean {
  return (
    !!metadata &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>)[VIA_CONNECT_LINK_KEY] === true
  );
}

/** The metadata with the mark set or removed; anything but an object counts as empty. */
function withConnectLinkMark(metadata: unknown, via: boolean): Prisma.InputJsonValue {
  const fields: Record<string, unknown> =
    metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...(metadata as Record<string, unknown>) } : {};
  if (via) fields[VIA_CONNECT_LINK_KEY] = true;
  else delete fields[VIA_CONNECT_LINK_KEY];
  return fields as Prisma.InputJsonValue;
}

/**
 * The mark on an update: set for a link's sign-in; for an owner's, removed
 * from the metadata it writes, or from the stored metadata when the update
 * keeps it (Business Profile), and written only then.
 */
function markedUpdate(
  data: Prisma.SocialConnectionUncheckedUpdateManyInput,
  stored: Prisma.JsonValue,
  via: boolean,
): Prisma.SocialConnectionUncheckedUpdateManyInput {
  const metadata = data.metadata === undefined ? stored : data.metadata;
  if (!via && !madeThroughConnectLink(metadata)) return data;
  return { ...data, metadata: withConnectLinkMark(metadata, via) };
}

export type SaveConnectionResult =
  /**
   * Saved. `locationCleared` (Business Profile only): the chosen location
   * isn't available to the account signed in to, so it was cleared and the
   * owner chooses again; its title, for the sentence ("" when it had none).
   */
  | { ok: true; locationCleared?: string }
  /** A connection with another account is there; nothing was written. */
  | { ok: false; reason: "different_account"; connectedName: string; signedInName: string }
  /** Google Business Profile: the chosen location couldn't be checked with the new sign-in; nothing was written. */
  | { ok: false; reason: "check_failed"; connectedName: string }
  /**
   * Google Business Profile: the new sign-in lacks the Business Profile
   * permission (a 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT); a retry can't help,
   * allowing it on Google's screen does. Nothing was written.
   */
  | { ok: false; reason: "permission_missing"; connectedName: string };

type StoredConnection = {
  id: string;
  updatedAt: Date;
  platform: Platform;
  accountIdentifier: string;
  metadata: Prisma.JsonValue;
  needsReconnect: boolean;
};

const BUSINESS_INFO_BASE = "https://mybusinessbusinessinformation.googleapis.com/v1";
const GBP_CHECK_TIMEOUT_MS = 15_000;

/** The location id of `accounts/{a}/locations/{l}` or `locations/{l}`, or null for a store code. */
function locationIdOf(resourceName: string): string | null {
  const match = /(?:^|\/)locations\/([^/]+)$/.exec(resourceName);
  return match ? match[1] : null;
}

/** What the new sign-in can do with the Business Profile location the connection posts to. */
type GbpLocationCheck = "kept" | "unavailable" | "check_failed" | "permission_missing";

/** Google's normalized 403 reasons on a listing failure (gbpLocation.ts), or none. */
function reasonsOf(failure: unknown): string[] {
  const reasons = (failure as { googleReasons?: unknown } | null)?.googleReasons;
  return Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === "string") : [];
}

/**
 * R38 client-journey L1: the one mapping from a failed Google answer to the
 * check, for the store-code search (the listing's kind) and the location id
 * (its 403's kind) alike. A missing permission is fixed on Google's screen;
 * access refused (every account, for a listing) is not this login's
 * location, so it is cleared for the chooser; anything else (unreadable,
 * our setup or quota, Google down) couldn't be told.
 */
function checkOfFailure(kind: GoogleFailureKind, failure: unknown): GbpLocationCheck {
  if (isGoogleScopeRefusal(reasonsOf(failure))) return "permission_missing";
  return kind === "access" ? "unavailable" : "check_failed";
}

async function gbpGet(url: string | URL, accessToken: string): Promise<Response> {
  // R36 review: runs while the person waits on Connect; bounded headers and body.
  return fetchWithinLimit(url, { headers: { Authorization: `Bearer ${accessToken}` } }, GBP_CHECK_TIMEOUT_MS);
}

/**
 * A store code is found only among the locations the signed-in account
 * manages, read with the shared paged listing (platforms/gbpLocation.ts) and
 * Google's storeCode filter. R26 platform-clients L2: the store-code lookup's
 * own rule, so a sign-in keeps what publishing would post to. Exactly one
 * match keeps it; more than one is unavailable. None is unavailable when the
 * list is complete or only accounts that refused access are missing (they
 * can't be posted to either), and so is a list every account refused
 * (checkOfFailure); none while an account failed, or the list ran
 * past its page cap, is check_failed, never "not found". Nothing is flagged
 * here: the token was just granted, and the row is being saved.
 */
async function checkGbpStoreCode(storeCode: string, accessToken: string): Promise<GbpLocationCheck> {
  const listing = await readGbpLocations({
    where: "GBP sign-in store code check",
    get: (url) => gbpGet(url, accessToken),
    used: () => null,
    locationsFilter: storeCodeFilter(storeCode),
  });
  if (!listing.ok) return checkOfFailure(listing.kind, listing.failure);
  const matches = exactStoreCodeMatches(listing.locations, storeCode).length;
  if (matches === 1) return "kept";
  if (matches > 1) return "unavailable";
  return listing.complete || listing.refusedOnly ? "unavailable" : "check_failed";
}

/**
 * R6 third review: whether the location this Business Profile connection
 * posts to can be used by the Google account just signed in to, read with the
 * NEW token (one Business Information call, readMask=name). 200: kept; an
 * access 403 or a 404 (another account, or the location deleted on Google):
 * unavailable, and the location is cleared so the chooser asks again;
 * a 403 for a missing permission: permission_missing, nothing written;
 * anything else (a 403 for our own setup or quota, 429, 5xx, network): it
 * couldn't be told, and nothing is written. No location chosen yet: nothing
 * to check.
 */
async function checkGbpLocation(existing: StoredConnection, accessToken: unknown): Promise<GbpLocationCheck> {
  const metadata = (existing.metadata ?? {}) as Record<string, unknown>;
  const locationName = typeof metadata.locationName === "string" ? metadata.locationName.trim() : "";
  if (!locationName) return "kept";
  if (typeof accessToken !== "string" || !accessToken) return "check_failed";
  try {
    const locationId = locationIdOf(locationName);
    if (!locationId) return await checkGbpStoreCode(locationName, accessToken);
    const response = await gbpGet(
      `${BUSINESS_INFO_BASE}/locations/${encodeURIComponent(locationId)}?readMask=name`,
      accessToken,
    );
    if (response.ok) return "kept";
    if (response.status === 404) return "unavailable";
    // R27 client-journey L4: only an access 403 is another account. Our own
    // API setup or quota (googleFailureKind "tryLater") says nothing about it.
    if (response.status === 403) {
      // R37: a body that can't be read is "try later" by the shared rule
      // (readGoogleErrorBody), as in the store-code search: check_failed.
      const failure = { status: 403, ...googleErrorFields(await readGoogleErrorBody(response)) };
      const check = checkOfFailure(googleFailureKind(failure), failure);
      if (check !== "check_failed") return check;
      logger.warn("[GBP] Couldn't check the location with the new sign-in", {
        connectionId: existing.id,
        status: 403,
        reasons: failure.googleReasons,
        ...(failure.googleBodyUnreadable ? { unreadable: true } : {}),
      });
      return "check_failed";
    }
    logger.warn("[GBP] Couldn't check the location with the new sign-in", { connectionId: existing.id, status: response.status });
    return "check_failed";
  } catch (error) {
    logger.warn("[GBP] Couldn't check the location with the new sign-in", {
      connectionId: existing.id,
      error: error instanceof Error ? error.name : typeof error,
    });
    return "check_failed";
  }
}

/** Is the stored connection for the same account as the sign-in? (Not Business Profile: see checkGbpLocation.) */
function sameAccount(
  existing: StoredConnection,
  incoming: { platform: Platform; accountIdentifier: string; metadata: unknown },
): boolean {
  let stored = connectionAccountKey(existing);
  let signedIn = connectionAccountKey(incoming);
  // A Pinterest row from before the account id was kept: compare usernames.
  const storedMetadata = (existing.metadata ?? {}) as Record<string, unknown>;
  if (incoming.platform === Platform.pinterest && !(typeof storedMetadata.accountId === "string" && storedMetadata.accountId)) {
    signedIn = incoming.accountIdentifier || null;
  }
  if (stored === null || signedIn === null) stored = signedIn = null;
  return stored === signedIn;
}

const SAVE_ATTEMPTS = 3;

type ConnectionWriter = Pick<Prisma.TransactionClient, "socialConnection">;

/**
 * R115-G: a Google save with a refresh token and a known Google account writes
 * the row and gives the token to the account's other connections in one
 * transaction (shareGoogleToken); any other save writes the row alone.
 */
async function writeConnection<T>(
  share: Omit<SharedGoogleToken, "fromId"> | null,
  write: (client: ConnectionWriter) => Promise<{ result: T; savedId: string | null }>,
): Promise<T> {
  if (!share) return (await write(prisma)).result;
  return prisma.$transaction(async (tx) => {
    const { result, savedId } = await write(tx);
    if (savedId) await shareGoogleToken(tx, { ...share, fromId: savedId });
    return result;
  });
}

/** The token a Google save gives to the account's other connections, or null when there is nothing to share. */
function googleShare(
  platform: Platform,
  googleAccountId: string | null | undefined,
  create: Omit<Prisma.SocialConnectionUncheckedCreateInput, "userId" | "workspaceId" | "platform">,
  workspaceId: string,
): Omit<SharedGoogleToken, "fromId"> | null {
  if (!GOOGLE_TOKEN_PLATFORMS.includes(platform) || !googleAccountId) return null;
  if (typeof create.refreshToken !== "string" || !create.refreshToken) return null;
  return {
    googleAccountId,
    workspaceId,
    accessToken: create.accessToken,
    refreshToken: create.refreshToken,
    expiresAt: create.expiresAt ? new Date(create.expiresAt) : null,
    scopes: create.scopes,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * The one save every connect goes through (each OAuth callback, and the
 * account chosen in a waiting choice, in Settings or on /c). R6 review low 1:
 * a sign-in replaces the workspace's connection for that platform only with
 * the same account (sameAccountVerdict), on the same row, so its post numbers
 * stay. A different account leaves the row and its tokens as they are;
 * changing account is Switch account, which disconnects first, so there is no
 * row and the new account is simply created.
 *
 * R6 second review 3: no last write wins. The update applies only while the
 * row is still the one compared (same id and updatedAt), and a create only
 * while there is no row; otherwise the row is read and compared again, so of
 * two different accounts signing in at once the second is refused.
 */
export async function saveSocialConnection({
  userId,
  workspaceId,
  viaConnectLink = false,
  platform,
  signedInName,
  googleAccountId,
  create,
  update,
}: ConnectionOwner & {
  platform: Platform;
  /** The name of the account the person signed in to, for the refusal sentence. */
  signedInName: string | null;
  /**
   * R115-G, YouTube and Business Profile: the Google account signed in to
   * (googleAccount.ts readGoogleAccountId), kept in the metadata; null when
   * Google did not say, which removes an old one and shares nothing.
   */
  googleAccountId?: string | null;
  create: Omit<Prisma.SocialConnectionUncheckedCreateInput, "userId" | "workspaceId" | "platform">;
  update: Prisma.SocialConnectionUncheckedUpdateManyInput;
}): Promise<SaveConnectionResult> {
  const where = { workspaceId_platform: { workspaceId, platform } };
  const incoming = { platform, accountIdentifier: create.accountIdentifier, metadata: create.metadata, accessToken: create.accessToken };
  const google = googleAccountId !== undefined && GOOGLE_TOKEN_PLATFORMS.includes(platform);
  const share = googleShare(platform, googleAccountId, create, workspaceId);
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    const existing = await prisma.socialConnection.findUnique({
      where,
      select: {
        id: true,
        updatedAt: true,
        platform: true,
        accountIdentifier: true,
        metadata: true,
        needsReconnect: true,
        refreshExpiresAt: true,
      },
    });
    if (!existing) {
      try {
        const refreshToken = typeof create.refreshToken === "string" ? create.refreshToken : null;
        let fields = google ? { ...create, metadata: withGoogleAccountId(create.metadata, googleAccountId ?? null, refreshToken) } : create;
        if (viaConnectLink) fields = { ...fields, metadata: withConnectLinkMark(fields.metadata, true) };
        const created = fields;
        await writeConnection(share, async (client) => {
          const row = await client.socialConnection.create({ data: { userId, workspaceId, platform, ...created } });
          // The created row is read only when there is a token to share
          // (Google): every other connect does exactly what it did before.
          return { result: undefined, savedId: share ? row.id : null };
        });
        return { ok: true };
      } catch (error) {
        // Another sign-in made the row meanwhile: compare against it.
        if (isUniqueViolation(error)) continue;
        throw error;
      }
    }

    const connectedName = connectedAccountName(toConnectionSummary(existing));
    let data = update;
    let locationCleared: string | undefined;
    if (platform === Platform.google_business_profile) {
      // R6 third review: never refused as another account. The new token is
      // saved in place; a location it can't use is cleared for the chooser.
      const location = await checkGbpLocation(existing, create.accessToken);
      if (location === "check_failed" || location === "permission_missing") return { ok: false, reason: location, connectedName };
      if (location === "unavailable") {
        const metadata = (existing.metadata ?? {}) as Record<string, unknown>;
        locationCleared = typeof metadata.locationTitle === "string" ? metadata.locationTitle : "";
        data = {
          ...update,
          metadata: { ...metadata, locationName: null, locationTitle: null } as Prisma.InputJsonValue,
        };
      }
    } else if (!sameAccount(existing, incoming)) {
      return {
        ok: false,
        reason: "different_account",
        connectedName,
        signedInName: signedInName?.trim() || `a different ${platformLabel(platform)} account`,
      };
    }
    // R96 review: a new end within an hour of the stored one keeps the stored
    // date, so the warning already sent for it is not sent again.
    if (data.refreshExpiresAt instanceof Date) {
      data = { ...data, refreshExpiresAt: keptRefreshEnd(existing.refreshExpiresAt, data.refreshExpiresAt) };
    }
    if (google) {
      // A sign-in may be another Google account (Business Profile is never
      // refused as one), so the id, and the tag of the token it was read for,
      // are always the new sign-in's.
      const metadata = data.metadata === undefined ? existing.metadata : data.metadata;
      if (googleAccountId || googleAccountIdOf(metadata) !== null) {
        const refreshToken = typeof data.refreshToken === "string" ? data.refreshToken : null;
        data = { ...data, metadata: withGoogleAccountId(metadata, googleAccountId ?? null, refreshToken) };
      }
    }
    data = markedUpdate(data, existing.metadata, viaConnectLink);
    const written = data;
    const count = await writeConnection(share, async (client) => {
      const { count: updated } = await client.socialConnection.updateMany({
        where: { id: existing.id, updatedAt: existing.updatedAt },
        data: written,
      });
      return { result: updated, savedId: updated === 1 ? existing.id : null };
    });
    if (count === 1) return locationCleared === undefined ? { ok: true } : { ok: true, locationCleared };
    // The row changed after it was compared: read it again.
  }
  throw new Error("The connection kept changing while it was being saved.");
}

export interface FacebookPageAccount {
  id: string;
  name: string;
  /** The Page access token from /me/accounts. */
  accessToken: string;
}

export async function saveFacebookPageConnection({
  userId,
  workspaceId,
  viaConnectLink,
  page,
  expiresAt,
}: ConnectionOwner & { page: FacebookPageAccount; expiresAt: Date }): Promise<SaveConnectionResult> {
  const fields = {
    accessToken: page.accessToken,
    refreshToken: null,
    expiresAt,
    accountIdentifier: page.id,
    metadata: {
      pageName: page.name,
    },
    ...HEALTHY,
  };

  return saveSocialConnection({
    userId,
    workspaceId,
    viaConnectLink,
    platform: Platform.facebook_page,
    signedInName: page.name,
    create: fields,
    update: fields,
  });
}

export interface InstagramAccountDetails {
  username: string;
  profilePicture: string | null;
}

/**
 * The Instagram account's username and picture, read with the linked Page's
 * token. `null` when Graph answers with an error, doesn't answer, or stalls
 * past `CONNECT_CALL_TIMEOUT_MS` (headers or body). Logged without the token.
 *
 * R36 review low 2: it never throws. Every caller reads it before anything is
 * saved, so a failure is "couldn't load that account, try again" (the choice
 * kept), never the catch-all that says the account may have been connected.
 */
export async function fetchInstagramAccountDetails(
  igAccountId: string,
  pageAccessToken: string,
  signal?: AbortSignal,
): Promise<InstagramAccountDetails | null> {
  const igUrl = new URL(`${META_GRAPH_BASE_URL}/${igAccountId}`);
  igUrl.searchParams.set("fields", "username,profile_picture_url");
  igUrl.searchParams.set("access_token", pageAccessToken);

  try {
    const igResponse = await fetchWithinLimit(igUrl.toString(), signal ? { signal } : undefined, CONNECT_CALL_TIMEOUT_MS);
    if (!igResponse.ok) {
      const errorText = await igResponse.text();
      console.error("[Instagram OAuth] Failed to fetch IG account:", errorText);
      return null;
    }

    const igData = (await igResponse.json()) as {
      username: string;
      profile_picture_url?: string;
    };

    return {
      username: igData.username,
      profilePicture: igData.profile_picture_url || null,
    };
  } catch (error) {
    // The error's kind only: a message could quote the address, which holds the token.
    console.error("[Instagram OAuth] No answer reading the IG account", {
      name: (error as Error | null)?.name,
      code: (error as { code?: unknown } | null)?.code,
    });
    return null;
  }
}

export async function saveInstagramConnection({
  userId,
  workspaceId,
  viaConnectLink,
  igAccountId,
  pageId,
  pageAccessToken,
  details,
  expiresAt,
}: ConnectionOwner & {
  igAccountId: string;
  /** The Facebook Page the Instagram account is linked to. */
  pageId: string;
  pageAccessToken: string;
  details: InstagramAccountDetails;
  expiresAt: Date;
}): Promise<SaveConnectionResult> {
  const fields = {
    accessToken: pageAccessToken,
    refreshToken: null,
    expiresAt,
    accountIdentifier: igAccountId,
    metadata: {
      username: details.username,
      profilePicture: details.profilePicture,
      pageId,
    },
    ...HEALTHY,
  };

  return saveSocialConnection({
    userId,
    workspaceId,
    viaConnectLink,
    platform: Platform.instagram,
    signedInName: details.username ? `@${details.username}` : null,
    create: fields,
    update: fields,
  });
}

/** The member token from LinkedIn's code exchange. */
export interface LinkedInToken {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
  /** R96: when the refresh token ends, as LinkedIn said; null clears an old one. */
  refreshExpiresAt?: Date | null;
  scope?: string | null;
}

export interface LinkedInProfile {
  sub: string;
  name: string;
  email: string | null;
  picture: string | null;
}

/** A company page the member administers. LinkedIn's ids may be numbers. */
export interface LinkedInOrganization {
  id?: string;
  name?: string;
  vanityName?: string | null;
}

/**
 * Saves the LinkedIn connection that posts to `organization`. It is stored as
 * the only entry of `metadata.organizations`: linkedinClient.ts posts as
 * `organizations[0]`.
 */
export async function saveLinkedInConnection({
  userId,
  workspaceId,
  viaConnectLink,
  token,
  profile,
  organization,
}: ConnectionOwner & {
  token: LinkedInToken;
  profile: LinkedInProfile;
  organization: LinkedInOrganization;
}): Promise<SaveConnectionResult> {
  const organizations = [organization];
  const fields = {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: token.expiresAt,
    refreshExpiresAt: token.refreshExpiresAt ?? null,
    scopes: token.scope || LINKEDIN_SCOPES.join(" "),
    metadata: {
      name: profile.name,
      email: profile.email,
      picture: profile.picture,
      organizations,
      // Shown as "Connected as <page>" in Settings (lib/connectionSummary.ts):
      // the company page posts go to, not a placeholder member id.
      username: organizations[0]?.name ?? null,
      // When the page's name was read: LinkedIn allows eight weeks for it
      // (server/connections/linkedinData.ts refreshes or deletes it daily).
      organizationsFetchedAt: new Date().toISOString(),
    } as unknown as Prisma.InputJsonValue,
    ...HEALTHY,
  };

  return saveSocialConnection({
    userId,
    workspaceId,
    viaConnectLink,
    platform: Platform.linkedin,
    signedInName: organization.name ?? null,
    create: { ...fields, accountIdentifier: profile.sub },
    update: fields,
  });
}

/** The tokens from Pinterest's code exchange. */
export interface PinterestToken {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date;
  /** The scopes Pinterest granted. */
  scopes: string[];
}

/**
 * Saves the Pinterest connection that posts to `board` (2026-11-10). A Pin
 * always goes on a board, so the board is part of the connection:
 * pinterestClient.ts reads `metadata.boardId`, and Settings shows the username
 * with the board's name (lib/connectionSummary.ts). To post to another board
 * the user connects again and chooses it.
 */
export async function savePinterestConnection({
  userId,
  workspaceId,
  viaConnectLink,
  token,
  account,
  board,
  apiEnv,
}: ConnectionOwner & {
  token: PinterestToken;
  account: PinterestAccount;
  board: PinterestBoard;
  /** Where the token was issued (lib/pinterestApi.ts pinterestApiEnv at connect); absent is live. */
  apiEnv?: PinterestApiEnv;
}): Promise<SaveConnectionResult> {
  const fields = {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken,
    expiresAt: token.expiresAt,
    accountIdentifier: account.username,
    scopes: token.scopes,
    metadata: {
      username: account.username,
      accountId: account.id,
      accountType: account.accountType,
      boardId: board.id,
      boardName: board.name,
      // Test mode (2 Dec 2026): a sandbox token works only on the sandbox, so
      // pinterestClient.ts refuses it in live mode, and the reverse. Live rows
      // stay as they were: no apiEnv means live.
      ...(apiEnv === "sandbox" ? { apiEnv } : {}),
    },
    ...HEALTHY,
  };

  return saveSocialConnection({
    userId,
    workspaceId,
    viaConnectLink,
    platform: Platform.pinterest,
    signedInName: account.username,
    create: fields,
    update: fields,
  });
}
