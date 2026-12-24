import { NextResponse } from "next/server";

import { unconfirmedRuleFor } from "@/app/api/upload/uploadBudget";
import { limitUncheckedResponse } from "@/lib/limitUnchecked";
import { logger } from "@/lib/logger";
import { emailVerificationAvailable } from "@/lib/workspaceStatus";

/**
 * Red team 2026-12-24: registration is open and sign-in does not need the
 * email confirmed, so a stranger can register an address they don't own (a
 * future client's) before its owner does. Whatever that account shares while
 * unconfirmed would outlive the real person's password reset: an invite (a
 * planted second owner), a client review link (the upcoming posts) or a
 * client connect link. So making any of them waits for the confirmation, as
 * the client upload link already does (R86-A). The real person has the email.
 * The same rule as that link: only where the free limits count the workspace
 * (unconfirmedRuleFor: not paying, exempt, grandfathered or the operator's),
 * which is where a stranger's fresh account always is, and never while the
 * app cannot send email, since no confirmation could arrive.
 */
export type ConfirmedShareKind = "invite" | "review" | "connect" | "client-links";

const WHAT: Record<ConfirmedShareKind, string> = {
  invite: "an invite link",
  review: "a client review link",
  connect: "a client connect link",
  "client-links": "new client links",
};

export function confirmEmailToShareMessage(kind: ConfirmedShareKind): string {
  return `Confirm your email address to make ${WHAT[kind]}. If the confirmation email is gone, use Resend email in the banner at the top of the page.`;
}

/** The 403 for an owner whose email is not confirmed yet, or null to go on. */
export async function unconfirmedOwnerRefusal(
  user: { emailVerifiedAt: Date | null },
  workspaceId: string,
  kind: ConfirmedShareKind,
): Promise<NextResponse | null> {
  if (user.emailVerifiedAt || !emailVerificationAvailable()) return null;
  let counted: boolean;
  try {
    counted = (await unconfirmedRuleFor(workspaceId)).counted;
  } catch (error) {
    logger.error("[confirmedOwner] Couldn't read the workspace for the unconfirmed rule", {
      error: error instanceof Error ? error.message : String(error),
      workspaceId,
      kind,
    });
    return limitUncheckedResponse();
  }
  if (!counted) return null;
  return NextResponse.json({ error: confirmEmailToShareMessage(kind), code: "EMAIL_UNCONFIRMED" }, { status: 403 });
}
