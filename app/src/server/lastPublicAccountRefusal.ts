import { prisma } from "@/lib/db";

/** The code tiktokClient.ts stores when TikTok refuses a public account before the audit passes. */
const PUBLIC_ACCOUNT_NOT_ALLOWED = "TIKTOK_PUBLIC_ACCOUNT_NOT_ALLOWED";

/**
 * Was this workspace's most recent settled TikTok result refused because the
 * account is public? A later success makes it false, so the notice clears by
 * itself once TikTok approves the app or the account turns private.
 *
 * One row, walked backwards on PostJobResult's [workspaceId, updatedAt] index;
 * the job's own workspace is checked too, so a row is never read across
 * workspaces even if its denormalized column were wrong.
 */
export async function lastTikTokPostRefusedForPublicAccount(workspaceId: string): Promise<boolean> {
  const latest = await prisma.postJobResult.findFirst({
    where: {
      workspaceId,
      postJob: { workspaceId },
      platform: "tiktok",
      status: { in: ["success", "failed"] },
    },
    orderBy: { updatedAt: "desc" },
    select: { errorCode: true },
  });
  return latest?.errorCode === PUBLIC_ACCOUNT_NOT_ALLOWED;
}
