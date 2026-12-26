import { AI_LIMITS } from "@/lib/aiGuards";
import { BILLING_FIELDS_SELECT } from "@/lib/billing";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { rateLimitWindow } from "@/lib/rateLimit";
import { serviceCapApplies } from "@/server/usage/usageLog";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Red team follow-up 2026-12-24: how many AI calls the workspace may still make
 * today, read without using one, so the pick can leave enough for the run's
 * captions. It reads the counters checkWorkspaceAiQuota (lib/aiGuards.ts)
 * spends; that check still decides every call, so this only plans.
 * run.aiBudget.test.ts holds the two together. Counters that can't be read
 * count as none left: the pick then makes its one call and no more.
 */
export async function aiCallsLeft(workspaceId: string): Promise<number> {
  try {
    const [owners, fields] = await Promise.all([
      prisma.workspaceMember.findMany({
        where: { workspaceId, role: "owner" },
        select: { userId: true, user: { select: { emailVerifiedAt: true } } },
      }),
      prisma.workspace.findUnique({ where: { id: workspaceId }, select: BILLING_FIELDS_SELECT }),
    ]);
    const smallDays = serviceCapApplies(fields ?? {}, false, new Date());
    const unconfirmed = owners.filter((owner) => smallDays && !owner.user.emailVerifiedAt);
    const limits = new Map<string, number>();
    const add = (counter: string, route: string, limit: number) => limits.set(rateLimitWindow(counter, route, DAY_MS).key, limit);
    add(`ai:workspace:${workspaceId}`, "ai/workspace-daily", AI_LIMITS.workspaceDailyCalls);
    for (const owner of owners) {
      const limit = unconfirmed.includes(owner) ? AI_LIMITS.unconfirmedOwnerDailyCalls : AI_LIMITS.ownerDailyCalls;
      add(`ai:owner:${owner.userId}`, "ai/owner-daily", limit);
    }
    if (owners.length > 0 && unconfirmed.length === owners.length) {
      add("ai:unconfirmed-accounts", "ai/unconfirmed-pool", AI_LIMITS.unconfirmedPoolDailyCalls);
    }
    const rows = await prisma.rateLimitEntry.findMany({
      where: { key: { in: [...limits.keys()] } },
      select: { key: true, count: true },
    });
    const used = new Map(rows.map((row) => [row.key, row.count]));
    return Math.max(0, Math.min(...[...limits].map(([key, limit]) => limit - (used.get(key) ?? 0))));
  } catch (error) {
    logger.warn("[auto-fill] Couldn't read the AI calls left today; the pick makes one call only", { workspaceId, error });
    return 0;
  }
}
