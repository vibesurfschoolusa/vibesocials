import type { Platform } from "@prisma/client";

import { billingFieldsSelect } from "@/lib/billing";
import { toConnectionSummary, type ConnectionSummary } from "@/lib/connectionSummary";
import { connectLinkPlatformConfigured, isConnectLinkTokenShape } from "@/lib/connectLink";
import { CONNECTION_EXPIRY_SELECT, expiryEnded, inExpiryWarningWindow } from "@/lib/connectionExpiry";
import { prisma } from "@/lib/db";
import { hashInviteToken } from "@/lib/inviteToken";
import { isWorkspaceOwner } from "@/lib/workspace";
import { planIncludes } from "@/lib/planFeatures";
import { withOperatorOwnership, workspaceBlock } from "@/lib/workspaceStatus";

/**
 * Client connect link (2026-11-11), server side: resolving a raw token to the
 * link it names (rule 2) and whether a platform's place in the workspace is
 * free for it (rule 3). Every public route and the callback wrapper go through
 * these; the workspace always comes from the link, never from the request.
 */

export type ActiveConnectLink = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  /** The owner the flow acts as. */
  createdById: string;
  /** What the link offers, as the owner chose it (configuration is checked per use). */
  platforms: Platform[];
  expiresAt: Date;
};

/**
 * The working link a raw token names, or null. Unknown, revoked, expired, a
 * creator who is no longer an owner, and a blocked workspace (paused, or with
 * billing on a trial or plan that ended) all give null, so every caller
 * answers them the same way.
 */
export async function findActiveConnectLink(token: string): Promise<ActiveConnectLink | null> {
  if (!isConnectLinkTokenShape(token)) return null;
  const row = await prisma.workspaceConnectLink.findUnique({
    where: { tokenHash: hashInviteToken(token) },
    select: {
      id: true,
      workspaceId: true,
      createdById: true,
      platforms: true,
      expiresAt: true,
      revokedAt: true,
      workspace: { select: { name: true, pausedAt: true, pausedReason: true, ...billingFieldsSelect() } },
    },
  });
  if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) return null;
  // R93-F: billed by hand (an operator among the owners) is never ended.
  const workspace = await withOperatorOwnership(row.workspaceId, row.workspace);
  if (workspaceBlock(workspace)) return null;
  // P1: without the plan feature the link is paused, answered as inactive; never revoked.
  if (!planIncludes(workspace, "clientLinks")) return null;
  // The flow acts as the creator, so the link dies with their ownership.
  if (!(await isWorkspaceOwner(row.createdById, row.workspaceId))) return null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    workspaceName: row.workspace.name,
    createdById: row.createdById,
    platforms: row.platforms,
    expiresAt: row.expiresAt,
  };
}

/** The link lists the platform and this site has its app credentials. */
export function linkOffers(link: Pick<ActiveConnectLink, "platforms">, platform: Platform): boolean {
  return link.platforms.includes(platform) && connectLinkPlatformConfigured(platform);
}

/**
 * A link fills an empty place and never replaces a working account: the place
 * is taken when the workspace has a connection for the platform that does not
 * need reconnecting. R6 M1: one about to end that cannot be renewed (its
 * warning window, lib/connectionExpiry.ts) counts as needing it, so the client
 * can reconnect it before posts start failing; the save updates that row.
 */
export async function placeTaken(workspaceId: string, platform: Platform): Promise<boolean> {
  const existing = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform } },
    select: CONNECTION_EXPIRY_SELECT,
  });
  return !!existing && !existing.needsReconnect && !inExpiryWarningWindow(existing);
}

/**
 * A connection as the visitor's page shows it. `reconnectSoon`: offer
 * Reconnect though it is not flagged; `ended`: its end date has passed.
 */
export type LinkConnection = ConnectionSummary & { reconnectSoon: boolean; ended: boolean };

/**
 * The workspace's connections as the visitor's page may show them: the
 * browser-safe summary Settings uses (names only, never tokens).
 */
export async function listLinkConnections(workspaceId: string): Promise<LinkConnection[]> {
  const rows = await prisma.socialConnection.findMany({
    where: { workspaceId },
    select: { accountIdentifier: true, metadata: true, ...CONNECTION_EXPIRY_SELECT },
  });
  const now = new Date();
  return rows.map((row) => ({
    ...toConnectionSummary(row),
    reconnectSoon: inExpiryWarningWindow(row, now),
    ended: expiryEnded(row, now),
  }));
}
