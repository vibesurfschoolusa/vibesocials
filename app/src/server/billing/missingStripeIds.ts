import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";

import { StripeApiError } from "./stripeApi";

/**
 * R92-B: Stripe ids stored on a workspace that Stripe says do not exist, as
 * for ids written under the sandbox keys and read under the live ones. The
 * one rule for checkout, the customer portal and deleting a workspace.
 */

/**
 * Stripe's own answer that the object asked for does not exist. Nothing
 * broader: an outage or any other refusal keeps everything stored.
 */
export function isResourceMissing(error: unknown): boolean {
  return error instanceof StripeApiError && error.code === "resource_missing";
}

/**
 * Every column the webhook writes from a subscription (subscriptionSync.ts
 * PlanWrite and planPaidAtWrite) apart from the trial date, which the app's
 * own trial wrote first and which the workspace keeps: it then reads "no plan
 * yet", or its trial, and paysForPlan is false.
 */
const PLAN_FROM_SUBSCRIPTION = {
  plan: null,
  planStatus: null,
  currentPeriodEnd: null,
  planEndsAt: null,
  planPaidAt: null,
} as const;

/**
 * Forgets what Stripe does not have. Without `subscriptionId`: the customer
 * is missing, so its id, its subscription's id and that plan are cleared.
 * With it: only that subscription is missing, so the customer stays and the
 * subscription and its plan are cleared, if it is the stored one.
 *
 * One conditional update on the ids it found, the webhook's guard: when
 * another request stored a different customer or subscription meanwhile, the
 * where matches nothing and that newer state is kept. True when it cleared.
 */
export async function forgetMissingStripeIds(input: {
  workspaceId: string;
  customerId: string;
  subscriptionId?: string;
}): Promise<boolean> {
  const { workspaceId, customerId, subscriptionId } = input;
  const { count } = subscriptionId
    ? await prisma.workspace.updateMany({
        where: { id: workspaceId, stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId },
        data: { stripeSubscriptionId: null, ...PLAN_FROM_SUBSCRIPTION },
      })
    : await prisma.workspace.updateMany({
        where: { id: workspaceId, stripeCustomerId: customerId },
        data: { stripeCustomerId: null, stripeSubscriptionId: null, ...PLAN_FROM_SUBSCRIPTION },
      });
  if (count > 0) {
    logger.warn("[billing] Stripe has no such object; the workspace's stored Stripe ids and plan were cleared", {
      workspaceId,
      missing: subscriptionId ? "subscription" : "customer",
    });
  }
  return count > 0;
}
