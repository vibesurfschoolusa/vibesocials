import { prisma } from "@/lib/db";
import { appReviewOpen } from "@/lib/platformApproval";

/** The code tiktokClient.ts stores when TikTok refuses a public account before the audit passes. */
const PUBLIC_ACCOUNT_NOT_ALLOWED = "TIKTOK_PUBLIC_ACCOUNT_NOT_ALLOWED";

/** Older refusals don't matter for the notice, and the window keeps the read short. */
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Was this workspace's most recent settled TikTok result refused because the
 * account is public? A later success makes it false (the account turned
 * private). R88-A: always false once TikTok approves the app
 * (lib/platformApproval.ts), whatever an earlier post was refused for, and
 * then nothing is read.
 *
 * TikTok results of the last 30 days only; one row, walked backwards on PostJobResult's [workspaceId, updatedAt] index;
 * the job's own workspace is checked too, so a row is never read across
 * workspaces even if its denormalized column were wrong.
 */
export async function lastTikTokPostRefusedForPublicAccount(workspaceId: string): Promise<boolean> {
  if (!appReviewOpen("tiktok")) return false;
  const latest = await prisma.postJobResult.findFirst({
    where: {
      workspaceId,
      postJob: { workspaceId },
      platform: "tiktok",
      status: { in: ["success", "failed"] },
      updatedAt: { gte: new Date(Date.now() - WINDOW_MS) },
    },
    orderBy: { updatedAt: "desc" },
    select: { errorCode: true },
    take: 1,
  });
  return latest?.errorCode === PUBLIC_ACCOUNT_NOT_ALLOWED;
}
