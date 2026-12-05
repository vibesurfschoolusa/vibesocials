import { PAST_DUE_GRACE_DAYS, planState, toBillingDate, type BillingFields } from "@/lib/billing";
import { utcDateLabel } from "@/lib/usageLimits";

/**
 * The admin page's billing sentences (21a, fix round 1): whether billing is
 * enforced, and what the stored fields mean, so each is true for every state.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** With billing off the plan states are not enforced; both admin pages say so (R85-S item 5). */
export const BILLING_OFF_NOTE = "Billing is off. Nothing is enforced.";

export function adminBillingLines(
  billing: BillingFields & { enabled: boolean },
  now: Date,
): { enforcement: string; state: string } {
  const enforcement = billing.enabled ? "Billing is on. This state is enforced." : BILLING_OFF_NOTE;
  return { enforcement, state: stateSentence(billing, now) };
}

/**
 * R10 review: when Stripe's paid invoice for the current subscription was
 * recorded (planPaidAt), or "None yet". A plan that stays "None yet" after its
 * first charge means the webhook is not receiving invoice.paid.
 */
export function adminPaidInvoiceValue(planPaidAt: Date | string | null | undefined): string {
  const paidAt = toBillingDate(planPaidAt);
  return paidAt ? `${paidAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : "None yet";
}

function stateSentence(billing: BillingFields, now: Date): string {
  const state = planState(billing, now);
  // R93-F: billed by hand (exemptFromBilling), as Settings and checkout treat it.
  if (billing.operatorOwned && !billing.billingExempt && state !== "active") {
    return "Billed by hand: an operator is among its owners, so it is offered no plan and never blocked for its plan.";
  }
  if (state === "exempt") {
    return billing.billingExempt
      ? "Exempt: never blocked for its plan, and on the default limits unless overridden below."
      : "Exempt: it was never offered a trial and has no plan (it was created while billing was off), so it is never blocked for its plan.";
  }
  if (state === "trial") {
    const endsAt = toBillingDate(billing.trialEndsAt) as Date;
    return `In a free trial until ${utcDateLabel(endsAt)}, on the Starter limits unless overridden below. Posting stops then unless a plan is chosen.`;
  }
  if (state === "active") {
    const periodEnd = toBillingDate(billing.currentPeriodEnd);
    if (billing.planStatus === "past_due" && periodEnd) {
      const stops = new Date(periodEnd.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS);
      return `On a plan whose last payment failed. Posting stops on ${utcDateLabel(stops)} unless it is paid.`;
    }
    return "On a plan, with that plan's limits.";
  }
  return "Ended: with billing on it cannot upload, create, schedule or publish, like a paused workspace. Posts that come due are marked failed and can be retried once a plan is active. Nothing is charged or deleted.";
}
