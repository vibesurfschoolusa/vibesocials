import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { platformLabel } from "@/lib/platforms";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import { sendEmail } from "@/server/notifications/email";

/**
 * R85-S item 4: the owners' email when the operator disconnects a platform at
 * the request of the person who connected it. Pure builder plus a best-effort
 * sender that never throws, as pauseEmail.ts.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildOperatorDisconnectEmail(params: { workspaceName: string; platform: Platform }): {
  subject: string;
  html: string;
} {
  const name = platformLabel(params.platform);
  return {
    subject: `${name} was disconnected from ${params.workspaceName} on Vibe Socials`,
    html: [
      `<p>Vibe Socials disconnected ${name} from <strong>${escapeHtml(params.workspaceName)}</strong> at the request of the person who connected that account. Its access tokens and the numbers read from it are deleted.</p>`,
      `<p>To post to ${name} again, an owner can connect it in Settings.</p>`,
      `<p>Questions: ${SUPPORT_EMAIL}.</p>`,
      "<p>— Vibe Socials</p>",
    ].join("\n"),
  };
}

/**
 * Email every owner once. `actionId` (the AdminAction row) keys the send, so
 * a repeat sends nothing twice. Logs and swallows every failure: the
 * disconnect is already done.
 */
export async function notifyOwnersOfOperatorDisconnect(args: {
  actionId: string;
  workspaceId: string;
  workspaceName: string;
  platform: Platform;
}): Promise<void> {
  try {
    const owners = await prisma.workspaceMember.findMany({
      where: { workspaceId: args.workspaceId, role: "owner" },
      select: { user: { select: { id: true, email: true } } },
    });
    const email = buildOperatorDisconnectEmail(args);
    for (const owner of owners) {
      await sendEmail(
        { to: owner.user.email, ...email },
        { idempotencyKey: `workspace-disconnect/${args.actionId}/${owner.user.id}` },
      );
    }
  } catch (error) {
    logger.error("[admin] Couldn't email the owners about a disconnect (ignored)", {
      error,
      workspaceId: args.workspaceId,
      platform: args.platform,
    });
  }
}
