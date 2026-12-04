import type { Prisma } from "@prisma/client";

import { StripeApiError } from "./stripeApi";

/**
 * R92-B: Stripe ids stored on a workspace that the account the keys belong to
 * does not have.
 *
 * resource_missing means "not in this key's account and mode", not "never
 * paid": with another account's key (or the sandbox key put back) the stored
 * plan may be real and still charged. So the app never clears on its own.
 * Checkout, the portal and deletion refuse with a sentence that sends the
 * owner to support, and the operator clears the link in /admin ("Clear the
 * Stripe link") once it is known to be a test.
 */

/**
 * Stripe's own answer that the object asked for does not exist. Nothing
 * broader: an outage or any other refusal keeps today's answers.
 */
export function isResourceMissing(error: unknown): boolean {
  return error instanceof StripeApiError && error.code === "resource_missing";
}

/**
 * What clearing the link writes: the two ids and every column the webhook
 * writes from a subscription (subscriptionSync.ts PlanWrite and
 * planPaidAtWrite), apart from the trial date, which the app's own trial wrote
 * first and which the workspace keeps. It then reads "no plan yet", or its
 * trial, and paysForPlan is false.
 */
export const STRIPE_LINK_CLEARED = {
  stripeCustomerId: null,
  stripeSubscriptionId: null,
  plan: null,
  planStatus: null,
  currentPeriodEnd: null,
  planEndsAt: null,
  planPaidAt: null,
} as const;

/**
 * Clears the link, guarded on the ids the caller read (the webhook's guard):
 * if either changed meanwhile, nothing is written. True when it cleared.
 */
export async function clearStripeLink(
  db: { workspace: Pick<Prisma.TransactionClient["workspace"], "updateMany"> },
  stored: { workspaceId: string; customerId: string | null; subscriptionId: string | null },
): Promise<boolean> {
  const { count } = await db.workspace.updateMany({
    where: { id: stored.workspaceId, stripeCustomerId: stored.customerId, stripeSubscriptionId: stored.subscriptionId },
    data: STRIPE_LINK_CLEARED,
  });
  return count > 0;
}
