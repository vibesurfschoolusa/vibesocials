import type { Platform } from "@prisma/client";

import { AUTO_FILL_DEFAULT_PLATFORMS, AUTO_FILL_OFFERED_PLATFORMS } from "@/lib/autoFill";
import type { BillingFields } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { googleLocationMissing } from "@/lib/googleLocation";
import { pausedByPlan } from "@/lib/planFeatures";
import { readPostingSlots } from "@/lib/postingSlots";
import { isWorkspaceOwner } from "@/lib/workspace";

export interface AutoFillSettingsAnswer {
  enabled: boolean;
  platforms: Platform[];
  includeChildren: boolean;
  /** "When photos run out": pictures the app makes. */
  picturePosts: boolean;
  /** The pictures' color; null for the logo's own. */
  brandColor: string | null;
  hasLogo: boolean;
  timeZone: string | null;
  postingTimes: number;
  usablePlatforms: Platform[];
  /** Google is connected with no business location chosen, so auto-fill leaves it out. Absent otherwise. */
  googleNeedsLocation?: true;
  stoppedBecauseOwnerLeft: boolean;
  lastRun: { kind: "week" | "now"; status: "started" | "done" | "failed"; postsBooked: number; at: string } | null;
  pausedByPlan?: true;
}

/**
 * The answer both the GET and the PUT give, so the Settings card draws from
 * one shape. Every read is scoped to the workspace id.
 */
export async function autoFillSettingsAnswer(workspace: BillingFields & { id: string }): Promise<AutoFillSettingsAnswer> {
  const workspaceId = workspace.id;
  const [row, connections, run] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        autoFillEnabledAt: true,
        autoFillUserId: true,
        autoFillTimeZone: true,
        autoFillPlatforms: true,
        autoFillIncludeChildren: true,
        autoFillPicturePosts: true,
        brandColor: true,
        logoUrl: true,
        postingSlots: true,
      },
    }),
    prisma.socialConnection.findMany({
      where: { workspaceId, needsReconnect: false, platform: { in: [...AUTO_FILL_OFFERED_PLATFORMS] } },
      select: { platform: true, metadata: true },
    }),
    // Newest by creation, either kind; `at` is its last state change.
    prisma.autoFillRun.findFirst({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      select: { kind: true, status: true, postsBooked: true, updatedAt: true },
    }),
  ]);

  const enabled = row?.autoFillEnabledAt != null;
  // The run acts as the person who turned it on, so it stops once they are no longer an owner.
  const stoppedBecauseOwnerLeft =
    enabled && (!row?.autoFillUserId || !(await isWorkspaceOwner(row.autoFillUserId, workspaceId)));
  // The run's own rule (book.ts usableOf): without a location every Google post fails.
  const googleNeedsLocation = connections.some(googleLocationMissing);
  const usable = new Set(connections.flatMap((c) => (googleLocationMissing(c) ? [] : [c.platform])));
  const saved = row?.autoFillPlatforms ?? [];

  return {
    enabled,
    platforms: saved.length > 0 ? saved : [...AUTO_FILL_DEFAULT_PLATFORMS],
    includeChildren: row?.autoFillIncludeChildren ?? false,
    picturePosts: row?.autoFillPicturePosts ?? false,
    brandColor: row?.brandColor ?? null,
    hasLogo: Boolean(row?.logoUrl),
    timeZone: row?.autoFillTimeZone ?? null,
    postingTimes: readPostingSlots(row?.postingSlots).length,
    usablePlatforms: AUTO_FILL_OFFERED_PLATFORMS.filter((platform) => usable.has(platform)),
    ...(googleNeedsLocation ? { googleNeedsLocation } : {}),
    stoppedBecauseOwnerLeft,
    lastRun: run
      ? {
          kind: run.kind === "now" ? "now" : "week",
          status: run.status === "done" || run.status === "failed" ? run.status : "started",
          postsBooked: run.postsBooked,
          at: run.updatedAt.toISOString(),
        }
      : null,
    ...pausedByPlan(workspace, "autoFill"),
  };
}
