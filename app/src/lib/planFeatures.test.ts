import { describe, expect, it } from "vitest";

import type { BillingFields } from "./billing";
import {
  PLAN_FEATURE_CODE,
  PLAN_FEATURE_MESSAGES,
  PLAN_FEATURES,
  planIncludes,
  planOffers,
  type PlanFeature,
} from "./planFeatures";
import { planFeatureResponse } from "./planFeatureResponse";

const NOW = new Date("2026-11-12T12:00:00Z");
const LATER = "2026-12-01T00:00:00Z";
const EARLIER = "2026-11-01T00:00:00Z";
const ON = { BILLING_ENABLED: "true" };
const OFF = {};

const WORKSPACES: Record<string, BillingFields> = {
  exemptByFlag: { billingExempt: true, plan: "starter", planStatus: "active" },
  // Created with billing off: no plan, no trial.
  exemptByAge: {},
  trial: { trialEndsAt: LATER },
  starter: { plan: "starter", planStatus: "active", currentPeriodEnd: LATER },
  growth: { plan: "growth", planStatus: "active", currentPeriodEnd: LATER },
  pro: { plan: "pro", planStatus: "trialing", currentPeriodEnd: LATER },
  growthPastDueInGrace: { plan: "growth", planStatus: "past_due", currentPeriodEnd: "2026-11-10T00:00:00Z" },
  trialEnded: { trialEndsAt: EARLIER },
  planEnded: { plan: "growth", planStatus: "canceled", currentPeriodEnd: EARLIER },
  unknownPlan: { plan: "enterprise", planStatus: "active", currentPeriodEnd: LATER },
};

describe("planIncludes", () => {
  it("knows the six features", () => {
    expect(PLAN_FEATURES).toEqual(["clientLinks", "bulk", "brandVoice", "monthlyReportEmail", "reviewAlerts", "autoFill"]);
  });

  it("weekly auto-fill follows the same rule: every workspace with billing off, not Starter with it on", () => {
    expect(planIncludes(WORKSPACES.starter, "autoFill", OFF, NOW)).toBe(true);
    expect(planIncludes(WORKSPACES.starter, "autoFill", ON, NOW)).toBe(false);
    expect(planIncludes(WORKSPACES.growth, "autoFill", ON, NOW)).toBe(true);
    expect(PLAN_FEATURE_MESSAGES.autoFill).toBe("Weekly auto-fill is part of the Growth and Pro plans. See Settings, Plan.");
  });

  // The table: which workspace gets which feature, with billing on and off.
  const table: Array<[keyof typeof WORKSPACES, boolean, boolean]> = [
    // workspace, billing off, billing on
    ["exemptByFlag", true, true],
    ["exemptByAge", true, true],
    ["trial", true, true],
    ["starter", true, false],
    ["growth", true, true],
    ["pro", true, true],
    ["growthPastDueInGrace", true, true],
    ["trialEnded", true, false],
    ["planEnded", true, false],
    ["unknownPlan", true, false],
  ];

  for (const [name, off, on] of table) {
    for (const feature of PLAN_FEATURES) {
      it(`${name}, ${feature}: ${off ? "included" : "not"} with billing off, ${on ? "included" : "not"} with it on`, () => {
        expect(planIncludes(WORKSPACES[name], feature, OFF, NOW)).toBe(off);
        expect(planIncludes(WORKSPACES[name], feature, ON, NOW)).toBe(on);
      });
    }
  }

  it("with billing off, includes every feature even for a row read without its billing columns", () => {
    for (const feature of PLAN_FEATURES) expect(planIncludes({}, feature, OFF, NOW)).toBe(true);
  });
});

// R23 security L1: which reason a person is given. An ended trial or Growth
// plan is one with the feature that has ended, not one without it.
describe("planOffers", () => {
  const starterEnded: BillingFields = { plan: "starter", planStatus: "canceled", currentPeriodEnd: EARLIER };
  const table: Array<[string, BillingFields, boolean]> = [
    ["exemptByFlag", WORKSPACES.exemptByFlag, true],
    ["exemptByAge", WORKSPACES.exemptByAge, true],
    ["trial", WORKSPACES.trial, true],
    ["starter", WORKSPACES.starter, false],
    ["growth", WORKSPACES.growth, true],
    ["pro", WORKSPACES.pro, true],
    ["trialEnded", WORKSPACES.trialEnded, true],
    ["planEnded (growth)", WORKSPACES.planEnded, true],
    ["starterEnded", starterEnded, false],
    ["unknownPlan", WORKSPACES.unknownPlan, false],
    // R94: an operator among the owners makes an ended plan "exempt" (planState),
    // so the links work (planIncludes) and the reason given must agree.
    ["starterEnded, operator owner", { ...starterEnded, operatorOwned: true }, true],
    ["starter active, operator owner", { ...WORKSPACES.starter, operatorOwned: true }, false],
  ];
  for (const [name, workspace, on] of table) {
    it(`${name}: ${on ? "offers" : "doesn't offer"} client links with billing on; offers them with billing off`, () => {
      expect(planOffers(workspace, "clientLinks", ON)).toBe(on);
      expect(planOffers(workspace, "clientLinks", OFF)).toBe(true);
    });
  }
});

describe("planFeatureResponse", () => {
  it("is null when the plan includes the feature", () => {
    expect(planFeatureResponse(WORKSPACES.growth, "clientLinks", ON, NOW)).toBeNull();
    expect(planFeatureResponse(WORKSPACES.starter, "clientLinks", OFF, NOW)).toBeNull();
    expect(planFeatureResponse(WORKSPACES.exemptByFlag, "clientLinks", ON, NOW)).toBeNull();
  });

  it("is the 403 with the code and the feature's sentence otherwise", async () => {
    const response = planFeatureResponse(WORKSPACES.starter, "clientLinks", ON, NOW);
    expect(response?.status).toBe(403);
    expect(await response?.json()).toEqual({
      error: "Client links are part of the Growth and Pro plans. See Settings, Plan.",
      code: PLAN_FEATURE_CODE,
    });
    expect(PLAN_FEATURE_CODE).toBe("PLAN_FEATURE");
  });

  it("has a sentence for every feature that names the plans and where to choose one", () => {
    for (const feature of PLAN_FEATURES as readonly PlanFeature[]) {
      expect(PLAN_FEATURE_MESSAGES[feature]).toMatch(/part of the Growth and Pro plans\. See Settings, Plan\.$/);
    }
  });
});
