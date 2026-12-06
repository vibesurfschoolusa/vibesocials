import { Platform, type Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { FETCH_TIMEOUT_CODE, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { logger } from "@/lib/logger";
import { madeThroughConnectLink } from "@/server/connections/saveConnection";
import { GOOGLE_ACCOUNT_ID_KEY, googleAccountIdOf } from "@/server/platforms/googleAccount";

/**
 * R100-V: removing a connection also withdraws the app's access at the
 * platform, as YouTube's developer policy asks of an app's own disconnect
 * control (III.D.2.c: "must programmatically revoke that token right away").
 *
 * A revoke ends the platform's whole grant, not one token:
 * - Google: "Revocation removes all OAuth 2.0 scopes previously granted to a
 *   project, invalidating any issued access or refresh tokens for all clients
 *   registered under that project" (developers.google.com/identity/protocols/
 *   oauth2/web-server). YouTube and Business Profile sign in through the one
 *   Google client, so one Google account's YouTube and Business Profile
 *   connections share it.
 * - TikTok: it "disconnects your app from the user's TikTok account"
 *   (developers.tiktok.com/doc/oauth-revoke-a-user-access-token).
 * So it is sent only when no live connection may still use that grant; the
 * person has not withdrawn the app while one does.
 *
 * R101: a connection made through a client's connect link is saved in the
 * link creator's name, but its Google account is the client's. So the
 * same-person rule holds only between connections no link made (the
 * saveConnection.ts mark); the workspace and same-account rules hold for all.
 * A connection saved before R101 has no mark and counts as the person's own,
 * so its revoke is skipped as before whenever that person has another Google
 * connection.
 *
 * R115-G: connections of one Google account (the id googleAccount.ts records)
 * may now hold the very same refresh token, so the same Google account, by its
 * id, shares the grant too, wherever and however it was connected.
 *
 * Meta (Facebook Page, Instagram): we keep Page tokens only, and Meta's
 * permission delete needs the person's user token. LinkedIn, Pinterest and X:
 * no revoke the app calls today. Nothing is sent for them.
 *
 * Each removal path: connectionsBeingRemoved before its delete and
 * revokesAfterRemoval after it, both in the deleting transaction (so the
 * tokens are the deleted row's, and a connection made since is seen), then
 * revokeAtPlatform once it has committed. Right before each call it looks
 * again (a Switch account to the same account may have saved since), so only
 * a sub-second race is left. Best effort: it never throws, and never blocks or
 * undoes the removal.
 */

export const REVOKE_TIMEOUT_MS = 5_000;
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const TIKTOK_REVOKE_URL = "https://open.tiktokapis.com/v2/oauth/revoke/";

const GOOGLE_PLATFORMS: Platform[] = [Platform.youtube, Platform.google_business_profile];

const REMOVED_SELECT = {
  id: true,
  platform: true,
  userId: true,
  workspaceId: true,
  accountIdentifier: true,
  metadata: true,
} satisfies Prisma.SocialConnectionSelect;

/** A connection being removed; its tokens are null where none is kept or it could not be opened. */
export type RemovedConnection = Prisma.SocialConnectionGetPayload<{ select: typeof REMOVED_SELECT }> & {
  accessToken: string | null;
  refreshToken: string | null;
};

export interface RevokeTarget {
  connectionId: string;
  workspaceId: string;
  platform: Platform;
  token: string;
  /** The live connections that may share the grant, looked for again right before the call. */
  sharedWhere: Prisma.SocialConnectionWhereInput;
  /**
   * R101: the live Google connections the same person connected (or handed
   * over); they share the grant unless a connect link made them. Null when
   * the rule does not apply: TikTok, or a removed connection a link made.
   */
  sameUserWhere?: Prisma.SocialConnectionWhereInput | null;
}

type ReadClient = {
  socialConnection: Pick<Prisma.TransactionClient["socialConnection"], "findMany" | "findUnique">;
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
};
type CheckClient = { socialConnection: Pick<Prisma.TransactionClient["socialConnection"], "findFirst" | "findMany"> };

const revokes = (platform: Platform) => GOOGLE_PLATFORMS.includes(platform) || platform === Platform.tiktok;

/**
 * Inside the deleting transaction, before the delete: the connections `where`
 * matches. A revocable one's tokens are opened on their own (lib/db.ts), so a
 * token that cannot be opened drops only that revoke (logged, ids only) and
 * never blocks the removal. A YouTube one's post results lose the video id and
 * link (policy III.D.2.c: the data stored under that consent goes), and so do
 * the workspace's YouTube results whose connection was removed before; the
 * result itself stays, so Activity and reports still show it as published on
 * its date, without a link. A raw UPDATE, so @updatedAt (publish-health's
 * "when it finished") stays as it was.
 */
export async function connectionsBeingRemoved(
  tx: ReadClient,
  where: Prisma.SocialConnectionWhereInput,
): Promise<RemovedConnection[]> {
  const rows = await tx.socialConnection.findMany({ where, select: REMOVED_SELECT });
  const removed: RemovedConnection[] = [];
  for (const row of rows) {
    if (row.platform === Platform.youtube) {
      await tx.$executeRaw`UPDATE "PostJobResult" SET "externalPostId" = NULL, "externalPostUrl" = NULL WHERE "platform" = 'youtube' AND ("externalPostId" IS NOT NULL OR "externalPostUrl" IS NOT NULL) AND ("socialConnectionId" = ${row.id} OR ("socialConnectionId" IS NULL AND "postJobId" IN (SELECT "id" FROM "PostJob" WHERE "workspaceId" = ${row.workspaceId})))`;
    }
    let tokens: { accessToken: string | null; refreshToken: string | null } = { accessToken: null, refreshToken: null };
    if (revokes(row.platform)) {
      try {
        tokens =
          (await tx.socialConnection.findUnique({ where: { id: row.id }, select: { accessToken: true, refreshToken: true } })) ??
          tokens;
      } catch {
        logger.warn("[revokeAtPlatform] revoke dropped: the stored token could not be opened", {
          platform: row.platform,
          connectionId: row.id,
          workspaceId: row.workspaceId,
        });
      }
    }
    removed.push({ ...row, ...tokens });
  }
  return removed;
}

/** The token a revoke sends, or null where the app sends none. */
function revokeToken(row: RemovedConnection): string | null {
  if (GOOGLE_PLATFORMS.includes(row.platform)) return row.refreshToken || row.accessToken || null;
  if (row.platform === Platform.tiktok) return row.accessToken || null;
  return null;
}

function metadataString(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : null;
}

/** "accounts/{id}" of a Business Profile location name, when one is chosen. */
function businessProfileAccount(metadata: unknown): string | null {
  return metadataString(metadata, "locationName")?.match(/^accounts\/[^/]+/)?.[0] ?? null;
}

/**
 * The live connections that may hold the same grant. Google: any YouTube or
 * Business Profile connection in the same workspace, of the same Google account
 * (R115-G, by its id), or of the same channel or Business Profile account (for
 * rows whose Google account was never read); the same person's are sameUserWhere.
 * TikTok: the same TikTok account (open_id) anywhere.
 */
function sharedGrantWhere(row: RemovedConnection): Prisma.SocialConnectionWhereInput {
  if (row.platform === Platform.tiktok) {
    return { platform: Platform.tiktok, accountIdentifier: row.accountIdentifier };
  }
  const sameAccount: Prisma.SocialConnectionWhereInput[] = [];
  const channelId = row.platform === Platform.youtube ? metadataString(row.metadata, "channelId") : null;
  if (channelId) {
    sameAccount.push({ platform: Platform.youtube, metadata: { path: ["channelId"], equals: channelId } });
  }
  const googleAccountId = googleAccountIdOf(row.metadata);
  if (googleAccountId) {
    sameAccount.push({ metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: googleAccountId } });
  }
  const account = row.platform === Platform.google_business_profile ? businessProfileAccount(row.metadata) : null;
  if (account) {
    sameAccount.push({
      platform: Platform.google_business_profile,
      metadata: { path: ["locationName"], string_starts_with: `${account}/` },
    });
  }
  return {
    platform: { in: GOOGLE_PLATFORMS },
    OR: [{ workspaceId: row.workspaceId }, ...sameAccount],
  };
}

/**
 * R101: the Google connections connected by the same person, including those
 * handed over to someone else since (account deletion). Which of them a link
 * made is read from the rows (mayShareGrant): a JSON "not" filter would also
 * drop the rows that have no mark. Null for TikTok and for a removed
 * connection a link made: the client's Google account is not the creator's.
 */
function sameUserWhere(
  row: RemovedConnection,
  sameAccountIds: readonly string[],
  removedIds: readonly string[],
): Prisma.SocialConnectionWhereInput | null {
  if (!GOOGLE_PLATFORMS.includes(row.platform) || madeThroughConnectLink(row.metadata)) return null;
  const samePerson: Prisma.SocialConnectionWhereInput[] = [{ userId: row.userId }];
  if (sameAccountIds.length > 0) samePerson.push({ id: { in: [...sameAccountIds] } });
  return { AND: [{ platform: { in: GOOGLE_PLATFORMS }, OR: samePerson }, { id: { notIn: [...removedIds] } }] };
}

/** Whether a live connection may hold the target's grant: the decision and the look right before the call. */
async function mayShareGrant(client: CheckClient, target: Pick<RevokeTarget, "sharedWhere" | "sameUserWhere">): Promise<boolean> {
  if (await client.socialConnection.findFirst({ where: target.sharedWhere, select: { id: true } })) return true;
  if (!target.sameUserWhere) return false;
  const samePerson = await client.socialConnection.findMany({ where: target.sameUserWhere, select: { metadata: true } });
  return samePerson.some((connection) => !madeThroughConnectLink(connection.metadata));
}

type RevokeIds = { platform: Platform; connectionId: string; workspaceId: string };

function logSkipped(ids: RevokeIds): void {
  logger.info("[revokeAtPlatform] revoke skipped: grant may be shared", ids);
}

/**
 * Inside the deleting transaction, once what goes is known (after the delete,
 * or before it, as account deletion decides before its handover): the revokes
 * to send once it commits. The rows being removed never count; one whose grant
 * another live connection may share is skipped and logged (ids only).
 * `sameAccountIds`: connections this person connected that pass to another
 * owner in the same transaction; they count as the same person's, here and in
 * the look right before the call.
 */
export async function revokesAfterRemoval(
  tx: CheckClient,
  removed: RemovedConnection[],
  options: { sameAccountIds?: readonly string[] } = {},
): Promise<RevokeTarget[]> {
  const removedIds = removed.map((row) => row.id);
  const targets: RevokeTarget[] = [];
  for (const row of removed) {
    const token = revokeToken(row);
    if (!token) continue;
    const check = {
      sharedWhere: { AND: [sharedGrantWhere(row), { id: { notIn: removedIds } }] },
      sameUserWhere: sameUserWhere(row, options.sameAccountIds ?? [], removedIds),
    };
    if (await mayShareGrant(tx, check)) {
      logSkipped({ platform: row.platform, connectionId: row.id, workspaceId: row.workspaceId });
      continue;
    }
    targets.push({ connectionId: row.id, workspaceId: row.workspaceId, platform: row.platform, token, ...check });
  }
  return targets;
}

function revokeRequest(target: RevokeTarget): { url: string; body: URLSearchParams } | null {
  if (GOOGLE_PLATFORMS.includes(target.platform)) {
    return { url: GOOGLE_REVOKE_URL, body: new URLSearchParams({ token: target.token }) };
  }
  if (target.platform === Platform.tiktok) {
    const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim();
    const clientSecret = process.env.TIKTOK_CLIENT_SECRET?.trim();
    if (!clientKey || !clientSecret) return null;
    return {
      url: TIKTOK_REVOKE_URL,
      body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, token: target.token }),
    };
  }
  return null;
}

async function revokeOne(target: RevokeTarget): Promise<void> {
  const ids: RevokeIds = { platform: target.platform, connectionId: target.connectionId, workspaceId: target.workspaceId };
  const request = revokeRequest(target);
  if (!request) {
    logger.warn("[revokeAtPlatform] revoke not sent: the app's platform keys are not set", ids);
    return;
  }
  // A connection saved since the commit (Switch account to the same account)
  // may hold the grant now; one that cannot be checked is left alone too.
  try {
    if (await mayShareGrant(prisma, target)) {
      logSkipped(ids);
      return;
    }
  } catch {
    logger.warn("[revokeAtPlatform] revoke not sent: could not check for a connection sharing the grant", ids);
    return;
  }
  try {
    const response = await fetchWithinLimit(
      request.url,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: request.body.toString() },
      REVOKE_TIMEOUT_MS,
    );
    // The answer's body says nothing we act on.
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      logger.warn("[revokeAtPlatform] the platform refused the revoke", { ...ids, status: response.status });
    }
  } catch (error) {
    // Only whether our time limit ended it: the error itself is never logged.
    const timedOut = (error as { code?: unknown } | null)?.code === FETCH_TIMEOUT_CODE;
    logger.warn("[revokeAtPlatform] revoke failed", { ...ids, timedOut });
  }
}

/** After the commit: each revoke, side by side, within REVOKE_TIMEOUT_MS each. Never throws. */
export async function revokeAtPlatform(targets: readonly RevokeTarget[]): Promise<void> {
  await Promise.all(targets.map((target) => revokeOne(target).catch(() => undefined)));
}

/** How many removed connections' YouTube results one daily run clears. */
export const REMOVED_YOUTUBE_LINKS_DAILY_LIMIT = 2_000;

/**
 * The rule at the source: a YouTube result whose connection is gone keeps no
 * video id or link (policy III.D.2.c). A removal clears its own results in its
 * transaction (connectionsBeingRemoved); the connection health sweep runs this
 * once a day for any left, such as those removed before R100-V. Bounded; a raw
 * UPDATE, so status and @updatedAt stay. Returns how many were cleared.
 */
export async function clearRemovedYouTubeLinks(limit: number = REMOVED_YOUTUBE_LINKS_DAILY_LIMIT): Promise<number> {
  return prisma.$executeRaw`UPDATE "PostJobResult" SET "externalPostId" = NULL, "externalPostUrl" = NULL WHERE "id" IN (SELECT "id" FROM "PostJobResult" WHERE "platform" = 'youtube' AND "socialConnectionId" IS NULL AND ("externalPostId" IS NOT NULL OR "externalPostUrl" IS NOT NULL) LIMIT ${limit})`;
}
