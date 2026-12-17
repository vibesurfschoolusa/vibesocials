import { billingEnabled, planState, type BillingEnv, type BillingFields } from "./billing";

/**
 * What each plan includes beyond its limits (P1, approved 2026-11-12). The one
 * rule every gated place calls; nothing else decides whether a workspace has a
 * feature. Pure apart from reading the environment, and free of server-only
 * imports so client code (lib/brandVoice.ts) may import it; the 403 for a
 * route is planFeatureResponse.ts.
 *
 * - Billing off: every feature, as before plans differed.
 * - Exempt (by its flag, or created with billing off): every feature.
 * - Trial: every feature, so a new person can try what Growth adds. The limits
 *   stay Starter's (usageLimits.ts), as before.
 * - Active: Growth and Pro include every feature; Starter none. An unknown plan
 *   value includes none: only the payment provider writes the column, and it
 *   writes a known plan, so an unknown one is a mistake that should not unlock
 *   paid features.
 * - Ended: none. The workspace is blocked from new work (workspaceStatus.ts)
 *   anyway, and its client links already answer as inactive.
 */

export const PLAN_FEATURES = ["clientLinks", "bulk", "brandVoice", "monthlyReportEmail", "reviewAlerts", "autoFill"] as const;

export type PlanFeature = (typeof PLAN_FEATURES)[number];

/** The plans that include every feature when active. */
const FEATURE_PLANS: readonly string[] = ["growth", "pro"];

export function planIncludes(
  workspace: BillingFields,
  // Every feature follows the same rule today; the name keeps each call site explicit.
  _feature: PlanFeature,
  env: BillingEnv = process.env,
  now: Date = new Date(),
): boolean {
  if (!billingEnabled(env)) return true;
  const state = planState(workspace, now);
  if (state === "exempt" || state === "trial") return true;
  if (state === "ended") return false;
  return typeof workspace.plan === "string" && FEATURE_PLANS.includes(workspace.plan);
}

/**
 * R23 security L1: whether the workspace's plan has the feature, its ended
 * state aside. An ended trial or Growth plan is one with the feature that has
 * ended (choosing Growth or Pro brings it back); an ended Starter plan never
 * had it. Only for which reason a person is told; access is planIncludes.
 */
export function planOffers(
  workspace: BillingFields,
  // Every feature follows the same rule today; the name keeps each call site explicit.
  _feature: PlanFeature,
  env: BillingEnv = process.env,
  now: Date = new Date(),
): boolean {
  if (!billingEnabled(env)) return true;
  // Exempt by its flag; or no plan: exempt for predating billing, a trial, or an ended trial.
  if (workspace.billingExempt || !workspace.plan) return true;
  // R94: an ended plan with an operator among the owners is "exempt" in planState, so
  // planIncludes lets the links work; the reason a person is given must say the same.
  if (planState(workspace, now) === "exempt") return true;
  return FEATURE_PLANS.includes(workspace.plan);
}

export const PLAN_FEATURE_CODE = "PLAN_FEATURE";

// Q1: "See", not "Choose": true for an owner without a plan (who chooses) and one on Starter (who switches).
const CHOOSE = "part of the Growth and Pro plans. See Settings, Plan.";

/** What a refused request answers, per feature. */
export const PLAN_FEATURE_MESSAGES: Record<PlanFeature, string> = {
  clientLinks: `Client links are ${CHOOSE}`,
  bulk: `Add many is ${CHOOSE}`,
  brandVoice: `Brand voice is ${CHOOSE}`,
  monthlyReportEmail: `The report logo and the monthly report email are ${CHOOSE}`,
  reviewAlerts: `New-review emails are ${CHOOSE}`,
  autoFill: `Weekly auto-fill is ${CHOOSE}`,
};

/**
 * For an owner route's GET: `{ pausedByPlan: true }` to spread into the answer
 * when the plan does not include the feature, and nothing otherwise, so the
 * answer with the feature is exactly what it was before plans differed.
 */
export function pausedByPlan(
  workspace: BillingFields,
  feature: PlanFeature,
  env: BillingEnv = process.env,
  now: Date = new Date(),
): { pausedByPlan?: true } {
  return planIncludes(workspace, feature, env, now) ? {} : { pausedByPlan: true };
}
