import { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { openSecret, sealSecret } from "@/lib/tokenCrypto";

import type { PinterestApiEnv, PinterestBoard } from "@/lib/pinterestApi";

import type { PinterestAccount } from "./pinterestAccount";
import {
  fetchInstagramAccountDetails,
  saveFacebookPageConnection,
  saveInstagramConnection,
  saveLinkedInConnection,
  savePinterestConnection,
  type FacebookPageAccount,
  type LinkedInOrganization,
  type LinkedInProfile,
} from "./saveConnection";

/**
 * Choosing which account to connect (2026-11-09).
 *
 * When a Facebook, Instagram or LinkedIn connect finds several accounts the
 * user manages, the OAuth callback connects none of them. It stores the
 * candidates here (with the tokens needed to connect any one of them, sealed)
 * and sends the user to `/settings?choose=<id>`, where they pick one. A
 * Pinterest connect does the same with the account's boards (2026-11-10): a Pin
 * always goes on a board, so the board is what the user chooses.
 *
 * A pending row belongs to the user who started the connect, in the workspace
 * it was started for, and lives 15 minutes. Starting another connect for the
 * same platform through the same flow replaces it.
 */

export const PENDING_CONNECTION_TTL_MS = 15 * 60 * 1000;

/** The platforms whose connect can end in a choice. */
export type ChoosablePlatform = "facebook_page" | "instagram" | "linkedin" | "pinterest";

export interface InstagramAccountCandidate {
  igAccountId: string;
  pageId: string;
  pageName: string;
  pageAccessToken: string;
  /** Read at connect time for the list; null when Graph didn't answer. */
  username: string | null;
}

/** What a pending row's sealed payload holds, per platform. */
export type PendingConnectionPayload =
  | {
      platform: "facebook_page";
      /** ISO time the user token (and so the Page tokens) expire. */
      expiresAt: string;
      pages: FacebookPageAccount[];
    }
  | {
      platform: "instagram";
      expiresAt: string;
      accounts: InstagramAccountCandidate[];
    }
  | {
      platform: "linkedin";
      token: {
        accessToken: string;
        refreshToken: string | null;
        expiresAt: string;
        /** R96: when the refresh token ends (ISO); absent in a choice saved before it existed. */
        refreshExpiresAt?: string | null;
        scope: string | null;
      };
      profile: LinkedInProfile;
      organizations: LinkedInOrganization[];
    }
  | {
      platform: "pinterest";
      token: {
        accessToken: string;
        refreshToken: string | null;
        expiresAt: string;
        scopes: string[];
      };
      account: PinterestAccount;
      boards: PinterestBoard[];
      /** "sandbox" when connected in test mode; absent (live) otherwise. */
      apiEnv?: PinterestApiEnv;
    };

/** One account the user can choose. Safe for the browser: no tokens. */
export interface PendingCandidate {
  id: string;
  name: string;
  detail?: string;
}

export interface LoadedPendingConnection {
  id: string;
  platform: ChoosablePlatform;
  payload: PendingConnectionPayload;
  /** When the choice ends by itself (R42 pages-a L6: a failed Cancel says the time left). */
  expiresAt: Date;
}

/**
 * Stores a connect that is waiting for the user's choice and returns its id.
 * Replaces any earlier pending connect this user started for the same
 * platform in this workspace through the same flow, and drops this user's
 * expired rows here.
 *
 * R56 client-journey-2 L2: a client link's flow saves its choice under the
 * link creator's user id, the same as that owner's own Settings connect. So
 * the flow is part of the key: `connectLinkId` is the link's id for a /c flow
 * and null for the owner's, and a new choice replaces only its own flow's.
 */
export async function createPendingConnection({
  workspaceId,
  userId,
  payload,
  connectLinkId = null,
}: {
  workspaceId: string;
  userId: string;
  payload: PendingConnectionPayload;
  connectLinkId?: string | null;
}): Promise<string> {
  const now = Date.now();
  const platform = payload.platform as Platform;

  const [, created] = await prisma.$transaction([
    prisma.pendingConnection.deleteMany({
      where: {
        workspaceId,
        userId,
        OR: [{ platform, connectLinkId }, { expiresAt: { lte: new Date(now) } }],
      },
    }),
    prisma.pendingConnection.create({
      data: {
        workspaceId,
        userId,
        platform,
        connectLinkId,
        payload: sealSecret(JSON.stringify(payload)),
        expiresAt: new Date(now + PENDING_CONNECTION_TTL_MS),
      },
      select: { id: true },
    }),
  ]);

  return created.id;
}

function isChoosablePlatform(platform: Platform): platform is ChoosablePlatform {
  return (
    platform === "facebook_page" ||
    platform === "instagram" ||
    platform === "linkedin" ||
    platform === "pinterest"
  );
}

/**
 * The pending connect `id`, if it exists, hasn't expired, and was started by
 * `userId` in `workspaceId`; otherwise null. An expired (or unreadable) row of
 * the caller's is deleted on the way.
 *
 * `flow`, when given, is the flow the caller reads for: null for the owner's
 * Settings, a link's id for /c. A row from another flow is not found and left
 * alone (R56 fix review: a client's choice carries the link creator's user id).
 */
export async function loadPendingConnection(
  id: string,
  owner: { workspaceId: string; userId: string },
  flow?: { connectLinkId: string | null },
): Promise<LoadedPendingConnection | null> {
  const row = await prisma.pendingConnection.findUnique({ where: { id } });
  if (!row || row.workspaceId !== owner.workspaceId || row.userId !== owner.userId) {
    return null;
  }
  if (flow && (row.connectLinkId ?? null) !== flow.connectLinkId) {
    return null;
  }

  if (row.expiresAt.getTime() <= Date.now() || !isChoosablePlatform(row.platform)) {
    await deletePendingConnection(row.id);
    return null;
  }

  let payload: PendingConnectionPayload;
  try {
    payload = JSON.parse(openSecret(row.payload)) as PendingConnectionPayload;
  } catch (error) {
    // Wrong key or a corrupt row: it can never be used, so drop it. The error
    // kind only — a parse error message would quote the (token-bearing) text.
    logger.warn("[PendingConnection] Could not read a pending connection; deleting it", {
      pendingConnectionId: row.id,
      error: error instanceof Error ? error.name : "unknown",
    });
    await deletePendingConnection(row.id);
    return null;
  }

  if (payload?.platform !== row.platform) {
    await deletePendingConnection(row.id);
    return null;
  }

  return { id: row.id, platform: row.platform, payload, expiresAt: row.expiresAt };
}

export async function deletePendingConnection(id: string): Promise<void> {
  // deleteMany: a row that is already gone (a double click, a parallel
  // request) is not an error.
  await prisma.pendingConnection.deleteMany({ where: { id } });
}

/**
 * R31 security-billing L1: every waiting choice whose 15 minutes have
 * passed, of any user and workspace. An unfinished choice holds sealed tokens
 * for every account it offered and nothing else ever deletes it. Runs in the
 * daily sweep's one step; never throws, so the sweep's other work goes on.
 */
export async function clearPassedPendingConnections(now: Date): Promise<number> {
  try {
    const { count } = await prisma.pendingConnection.deleteMany({ where: { expiresAt: { lte: now } } });
    return count;
  } catch (error) {
    logger.warn("[PendingConnection] clearing passed choices failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return 0;
  }
}

/** The accounts to choose from: ids and names only, never tokens. */
export function listPendingCandidates(payload: PendingConnectionPayload): PendingCandidate[] {
  switch (payload.platform) {
    case "facebook_page":
      return payload.pages.map((page) => ({ id: page.id, name: page.name }));
    case "instagram":
      return payload.accounts.map((account) => ({
        id: account.igAccountId,
        name: account.pageName,
        ...(account.username ? { detail: `@${account.username}` } : {}),
      }));
    case "linkedin":
      return payload.organizations.map((org) => ({
        id: String(org.id),
        name: org.name ?? String(org.id),
        ...(org.vanityName ? { detail: `linkedin.com/company/${org.vanityName}` } : {}),
      }));
    case "pinterest":
      return payload.boards.map((board) => ({
        id: board.id,
        name: board.name,
        // Only you (and people you invite) see Pins on a secret board.
        ...(board.privacy === "SECRET" ? { detail: "Secret board" } : {}),
      }));
  }
}

export type ConnectPendingResult =
  | { ok: true }
  /** `candidateId` is not one of this pending connect's accounts. */
  | { ok: false; reason: "unknown_candidate" }
  /** The platform wouldn't describe the chosen account (Instagram only). */
  | { ok: false; reason: "provider_failed" }
  /** R6 review low 1: not the account already connected; nothing was saved. */
  | { ok: false; reason: "different_account"; connectedName: string; signedInName: string }
  /** Whether it is the account connected couldn't be checked (Business Profile only); nothing was saved. */
  | { ok: false; reason: "check_failed"; connectedName: string }
  /** Business Profile only, which never has a waiting choice: kept so the save's result passes through. */
  | { ok: false; reason: "permission_missing"; connectedName: string };

/**
 * Connects the chosen account exactly as the OAuth callback connects a lone
 * one. Leaves the pending row alone; the caller deletes it on success.
 */
export async function connectPendingCandidate(
  pending: LoadedPendingConnection,
  candidateId: string,
  /** `viaConnectLink`: the choice ends a client's connect link flow (saveConnection.ts's mark). */
  owner: { workspaceId: string; userId: string; viaConnectLink?: boolean },
): Promise<ConnectPendingResult> {
  const { payload } = pending;

  switch (payload.platform) {
    case "facebook_page": {
      const page = payload.pages.find((p) => p.id === candidateId);
      if (!page) return { ok: false, reason: "unknown_candidate" };

      return saveFacebookPageConnection({
        ...owner,
        page,
        expiresAt: new Date(payload.expiresAt),
      });
    }

    case "instagram": {
      const account = payload.accounts.find((a) => a.igAccountId === candidateId);
      if (!account) return { ok: false, reason: "unknown_candidate" };

      const details = await fetchInstagramAccountDetails(
        account.igAccountId,
        account.pageAccessToken,
      );
      if (!details) return { ok: false, reason: "provider_failed" };

      return saveInstagramConnection({
        ...owner,
        igAccountId: account.igAccountId,
        pageId: account.pageId,
        pageAccessToken: account.pageAccessToken,
        details,
        expiresAt: new Date(payload.expiresAt),
      });
    }

    case "linkedin": {
      const organization = payload.organizations.find((org) => String(org.id) === candidateId);
      if (!organization) return { ok: false, reason: "unknown_candidate" };

      return saveLinkedInConnection({
        ...owner,
        token: {
          accessToken: payload.token.accessToken,
          refreshToken: payload.token.refreshToken,
          expiresAt: new Date(payload.token.expiresAt),
          refreshExpiresAt: payload.token.refreshExpiresAt ? new Date(payload.token.refreshExpiresAt) : null,
          scope: payload.token.scope,
        },
        profile: payload.profile,
        organization,
      });
    }

    case "pinterest": {
      const board = payload.boards.find((b) => b.id === candidateId);
      if (!board) return { ok: false, reason: "unknown_candidate" };

      return savePinterestConnection({
        ...owner,
        token: {
          accessToken: payload.token.accessToken,
          refreshToken: payload.token.refreshToken,
          expiresAt: new Date(payload.token.expiresAt),
          scopes: payload.token.scopes,
        },
        account: payload.account,
        board,
        ...(payload.apiEnv === "sandbox" ? { apiEnv: "sandbox" as const } : {}),
      });
    }
  }
}
