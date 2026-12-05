import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R93-F item 1: one rule for "billed by hand" (exemptFromBilling: the Exempt
 * flag, or an operator among the owners). Settings and checkout already follow
 * it. The posting block uses it too, through withOperatorOwnership, which
 * reads the owners only when the billing block would otherwise apply.
 */

const h = vi.hoisted(() => ({ memberFindMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { workspaceMember: { findMany: h.memberFindMany } } }));

import { planState, type BillingFields } from "./billing";
import {
  PLAN_ENDED_CODE,
  trialDaysLeftNotice,
  trialEndingNotice,
  WORKSPACE_PAUSED_CODE,
  withOperatorOwnership,
  workspaceBlock,
} from "./workspaceStatus";

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ENDED_TRIAL = { billingExempt: false, plan: null, planStatus: null, trialEndsAt: new Date(NOW.getTime() - DAY) };
const ENDED_PLAN = { billingExempt: false, plan: "growth", planStatus: "canceled", currentPeriodEnd: new Date(NOW.getTime() - 30 * DAY) };
const IN_TRIAL = { billingExempt: false, plan: null, planStatus: null, trialEndsAt: new Date(NOW.getTime() + DAY) };
const VERIFIED = new Date("2026-11-01T00:00:00Z");

const operatorOwner = { user: { email: "Ops@Example.com", emailVerifiedAt: VERIFIED } };
const ordinaryOwner = { user: { email: "owner@example.com", emailVerifiedAt: VERIFIED } };

beforeEach(() => {
  h.memberFindMany.mockReset();
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("withOperatorOwnership", () => {
  it.each([
    ["an ended trial", ENDED_TRIAL],
    ["an ended plan", ENDED_PLAN],
  ])("billing on, %s with an operator among the owners: not blocked", async (_name, billing) => {
    h.memberFindMany.mockResolvedValue([ordinaryOwner, operatorOwner]);
    const workspace: BillingFields = await withOperatorOwnership("ws-1", billing, NOW);
    expect(workspace.operatorOwned).toBe(true);
    expect(workspaceBlock(workspace, NOW)).toBeNull();
    expect(planState(workspace, NOW)).toBe("exempt");
    // One bounded read of the owners, of this workspace only.
    expect(h.memberFindMany).toHaveBeenCalledTimes(1);
    const query = h.memberFindMany.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "ws-1", role: "owner" });
    expect(query.select).toEqual({ user: { select: { email: true, emailVerifiedAt: true } } });
    expect(typeof query.take).toBe("number");
  });

  it("billing on, an ordinary ended trial: blocked as today", async () => {
    h.memberFindMany.mockResolvedValue([ordinaryOwner]);
    const workspace: BillingFields = await withOperatorOwnership("ws-1", ENDED_TRIAL, NOW);
    expect(workspace.operatorOwned).toBeUndefined();
    expect(workspaceBlock(workspace, NOW)?.code).toBe(PLAN_ENDED_CODE);
  });

  it("an operator address that is not confirmed does not count", async () => {
    h.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: null } }]);
    const workspace = await withOperatorOwnership("ws-1", ENDED_TRIAL, NOW);
    expect(workspaceBlock(workspace, NOW)?.code).toBe(PLAN_ENDED_CODE);
  });

  it("billing off: no owners query at all, and no block", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    const workspace = await withOperatorOwnership("ws-1", ENDED_TRIAL, NOW);
    expect(h.memberFindMany).not.toHaveBeenCalled();
    expect(workspaceBlock(workspace, NOW)).toBeNull();
  });

  it.each([
    ["a trial still running", IN_TRIAL],
    ["an Exempt workspace", { ...ENDED_TRIAL, billingExempt: true }],
    ["a workspace made while billing was off", { billingExempt: false, plan: null, trialEndsAt: null }],
  ])("billing on, %s: no owners query", async (_name, billing) => {
    const workspace = await withOperatorOwnership("ws-1", billing, NOW);
    expect(h.memberFindMany).not.toHaveBeenCalled();
    expect(workspace).toEqual(billing);
  });

  it("no operator listed: no owners query, blocked as today", async () => {
    vi.stubEnv("ADMIN_EMAILS", "");
    const workspace = await withOperatorOwnership("ws-1", ENDED_TRIAL, NOW);
    expect(h.memberFindMany).not.toHaveBeenCalled();
    expect(workspaceBlock(workspace, NOW)?.code).toBe(PLAN_ENDED_CODE);
  });

  it("a paused workspace stays paused, operator or not", async () => {
    h.memberFindMany.mockResolvedValue([operatorOwner]);
    const workspace = await withOperatorOwnership("ws-1", { ...ENDED_TRIAL, pausedAt: NOW, pausedReason: null }, NOW);
    expect(workspaceBlock(workspace, NOW)?.code).toBe(WORKSPACE_PAUSED_CODE);
  });
});

describe("planState with operatorOwned", () => {
  it("an operator-owned workspace never reads as ended, and keeps its other states", () => {
    expect(planState({ ...ENDED_TRIAL, operatorOwned: true }, NOW)).toBe("exempt");
    expect(planState({ ...IN_TRIAL, operatorOwned: true }, NOW)).toBe("trial");
    expect(planState({ plan: "growth", planStatus: "active", operatorOwned: true }, NOW)).toBe("active");
    expect(planState({ ...ENDED_TRIAL, operatorOwned: false }, NOW)).toBe("ended");
  });
});

// R93-F fix round 3: the "Choose a plan" lines of a running trial.
describe("the trial lines with an operator among the owners", () => {
  const LAST_DAYS = { ...IN_TRIAL, trialEndsAt: new Date(NOW.getTime() + 2 * DAY) };
  const EARLIER = { ...IN_TRIAL, trialEndsAt: new Date(NOW.getTime() + 10 * DAY) };

  it("withOperatorOwnership reads the owners of a running trial only when asked for that state", async () => {
    h.memberFindMany.mockResolvedValue([operatorOwner]);
    expect(await withOperatorOwnership("ws-1", IN_TRIAL, NOW)).toEqual(IN_TRIAL);
    expect(h.memberFindMany).not.toHaveBeenCalled();
    const workspace: BillingFields = await withOperatorOwnership("ws-1", IN_TRIAL, NOW, ["trial"]);
    expect(workspace.operatorOwned).toBe(true);
    // Still a trial: only the lines read it, the block and the features already allow a trial.
    expect(planState(workspace, NOW)).toBe("trial");
  });

  it("no line for a workspace billed by hand; the lines as today otherwise", () => {
    expect(trialEndingNotice({ ...LAST_DAYS, operatorOwned: true }, "owner", NOW)).toBeNull();
    expect(trialDaysLeftNotice({ ...EARLIER, operatorOwned: true }, "owner", NOW)).toBeNull();
    expect(trialEndingNotice(LAST_DAYS, "owner", NOW)).toMatch(/Choose a plan in Settings\.$/);
    expect(trialDaysLeftNotice(EARLIER, "owner", NOW)).toBe("Free trial: 10 days left.");
  });
});
