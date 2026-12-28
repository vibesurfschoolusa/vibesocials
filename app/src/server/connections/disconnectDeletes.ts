import { Platform, type Prisma } from "@prisma/client";

import type { prisma } from "@/lib/db";

/**
 * What a Disconnect deletes beside the connection itself (its tokens), for
 * the owner's Disconnect (api/connections/[platform]) and the operator's
 * (R85-S, server/admin/actions.ts), so both keep the same promise.
 *
 * The numbers read through the connection go in the same transaction (YouTube
 * API Services policy 2026-11-09, and F3 for every platform): the workspace's
 * post numbers for the platform (one connection per platform per workspace, so
 * they are this connection's) and, for Google Business Profile, the copies of
 * the listing's daily numbers stored until 2026-12-28, which were only ever
 * read through the workspace's one GBP connection (nothing stores them now,
 * server/listingNumbers.ts). R31 security-billing L1: an unfinished account choice holds
 * sealed tokens for every account it offered, so it goes too (privacy page:
 * platform tokens are deleted on disconnect). The second entry is always the
 * unfinished choices' delete.
 */
export function disconnectDeletes(
  db: Prisma.TransactionClient | typeof prisma,
  workspaceId: string,
  platform: Platform,
) {
  return [
    db.postMetric.deleteMany({ where: { workspaceId, platform } }),
    db.pendingConnection.deleteMany({ where: { workspaceId, platform } }),
    ...(platform === Platform.google_business_profile
      ? [db.locationMetricDaily.deleteMany({ where: { workspaceId } })]
      : []),
  ];
}
