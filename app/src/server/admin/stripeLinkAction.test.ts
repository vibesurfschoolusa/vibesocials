import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R92-B fix round 3: "Clear the Stripe link", the operator's way to forget
 * Stripe ids that name nothing in the account the keys belong to (the sandbox
 * tests, once the live keys are in). It clears what the webhook wrote from the
 * subscription, keeps the trial date, and records the old ids so they can be
 * put back by hand.
 */

const db = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  lockedRow: null as Record<string, unknown> | null,
  stripeRow: null as Record<string, unknown> | null,
  updateMany: vi.fn(),
  actionCreate: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/lib/db", () => {
  const tx = {
    $executeRaw: (...args: unknown[]) => {
      db.order.push("lock");
      return db.executeRaw(...args);
    },
    workspace: {
      // The locked row first, then the Stripe columns: told apart by what is selected.
      findUnique: async ({ select }: { select: Record<string, boolean> }) =>
        select.stripeCustomerId ? db.stripeRow : db.lockedRow,
      updateMany: (args: unknown) => {
        db.order.push("clear");
        return db.updateMany(args);
      },
    },
    adminAction: {
      create: (args: unknown) => {
        db.order.push("record");
        return db.actionCreate(args);
      },
    },
  };
  return { prisma: { $transaction: (callback: (client: unknown) => unknown) => callback(tx) } };
});

import { clearWorkspaceStripeLink, validateClearStripeLinkBody } from "./actions";

const OPS = { userId: "op-1", email: "ops@example.com" };
const PERIOD_END = new Date("2026-12-20T00:00:00Z");
const PAID_AT = new Date("2026-11-20T00:00:00Z");
const TRIAL_END = new Date("2026-12-24T23:59:59.999Z");

beforeEach(() => {
  db.executeRaw.mockReset();
  db.updateMany.mockReset();
  db.updateMany.mockResolvedValue({ count: 1 });
  db.actionCreate.mockReset();
  db.actionCreate.mockResolvedValue({ id: "act-1" });
  db.order = [];
  db.lockedRow = { id: "ws-1", name: "Surf Co", billingExempt: false, trialEndsAt: TRIAL_END };
  db.stripeRow = {
    stripeCustomerId: "cus_old",
    stripeSubscriptionId: "sub_old",
    plan: "growth",
    planStatus: "active",
    currentPeriodEnd: PERIOD_END,
    planEndsAt: null,
    planPaidAt: PAID_AT,
  };
});

const CLEARED = {
  stripeCustomerId: null,
  stripeSubscriptionId: null,
  plan: null,
  planStatus: null,
  currentPeriodEnd: null,
  planEndsAt: null,
  planPaidAt: null,
};

describe("clearWorkspaceStripeLink", () => {
  it("under the row lock, clears the ids and the plan columns, keeps the trial date, and records the old values", async () => {
    expect(await clearWorkspaceStripeLink({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "changed" });
    expect(db.order).toEqual(["lock", "clear", "record"]);
    const [update] = db.updateMany.mock.calls[0];
    // Guarded on the ids it read, as the webhook's writes are.
    expect(update).toEqual({
      where: { id: "ws-1", stripeCustomerId: "cus_old", stripeSubscriptionId: "sub_old" },
      data: CLEARED,
    });
    expect(update.data).not.toHaveProperty("trialEndsAt");
    expect(db.actionCreate).toHaveBeenCalledWith({
      data: {
        operatorUserId: "op-1",
        operatorEmail: "ops@example.com",
        workspaceId: "ws-1",
        workspaceName: "Surf Co",
        action: "stripe-unlink",
        detail: {
          old: {
            stripeCustomerId: "cus_old",
            stripeSubscriptionId: "sub_old",
            plan: "growth",
            planStatus: "active",
            currentPeriodEnd: PERIOD_END.toISOString(),
            planEndsAt: null,
            planPaidAt: PAID_AT.toISOString(),
          },
          new: CLEARED,
        },
      },
      select: { id: true },
    });
  });

  it("clears a customer alone, or a subscription alone", async () => {
    db.stripeRow = { ...db.stripeRow, stripeSubscriptionId: null, plan: null, planStatus: null, currentPeriodEnd: null, planPaidAt: null };
    expect(await clearWorkspaceStripeLink({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "changed" });
    expect(db.updateMany.mock.calls[0][0].where).toEqual({ id: "ws-1", stripeCustomerId: "cus_old", stripeSubscriptionId: null });

    db.stripeRow = { ...db.stripeRow, stripeCustomerId: null, stripeSubscriptionId: "sub_old" };
    expect(await clearWorkspaceStripeLink({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "changed" });
    expect(db.updateMany.mock.calls[1][0].where).toEqual({ id: "ws-1", stripeCustomerId: null, stripeSubscriptionId: "sub_old" });
  });

  it("does nothing and records nothing when no Stripe id is stored", async () => {
    db.stripeRow = { ...db.stripeRow, stripeCustomerId: null, stripeSubscriptionId: null };
    expect(await clearWorkspaceStripeLink({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "unchanged" });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("a workspace that does not exist is not found", async () => {
    db.lockedRow = null;
    expect(await clearWorkspaceStripeLink({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "not_found" });
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});

describe("validateClearStripeLinkBody", () => {
  it("takes the typed word clear, ignoring case and outer spaces", () => {
    expect(validateClearStripeLinkBody({ confirm: "clear" })).toEqual({ ok: true });
    expect(validateClearStripeLinkBody({ confirm: "  Clear " })).toEqual({ ok: true });
  });

  it("refuses anything else with a sentence that says what to type", () => {
    for (const body of [{}, { confirm: "" }, { confirm: "cleared" }, { confirm: "yes" }, { confirm: 1 }, null, "clear"]) {
      expect(validateClearStripeLinkBody(body), JSON.stringify(body)).toEqual({ ok: false, error: "Type clear to confirm." });
    }
  });
});
