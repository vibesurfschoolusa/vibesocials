import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  billingExempt: boolean;
  plan: string | null;
  planStatus: string | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  billingUserId?: string | null;
  planEndsAt?: Date | null;
  planPaidAt?: Date | null;
};

/** R92-B: what forgetting a customer Stripe does not have writes: the ids and every column its subscription wrote, not the trial date. */
const FORGET_CUSTOMER = {
  stripeCustomerId: null,
  stripeSubscriptionId: null,
  plan: null,
  planStatus: null,
  currentPeriodEnd: null,
  planEndsAt: null,
  planPaidAt: null,
};

const m = vi.hoisted(() => ({
  row: null as Row | null,
  writes: [] as unknown[],
  payerWrites: [] as unknown[],
  createCustomer: vi.fn(),
  createCheckoutSession: vi.fn(),
  createPortalSession: vi.fn(),
  listCustomerSubscriptions: vi.fn(),
  listCheckoutSessions: vi.fn(),
  expireCheckoutSession: vi.fn(),
  updateCustomerEmail: vi.fn(),
  order: [] as string[],
  owners: [] as Array<{ user: { email: string; emailVerifiedAt: Date | null } }>,
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({ logger: m.logger }));
vi.mock("./stripeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stripeApi")>()),
  createCustomer: m.createCustomer,
  createCheckoutSession: m.createCheckoutSession,
  createPortalSession: m.createPortalSession,
  listCustomerSubscriptions: m.listCustomerSubscriptions,
  listCheckoutSessions: m.listCheckoutSessions,
  expireCheckoutSession: m.expireCheckoutSession,
  updateCustomerEmail: m.updateCustomerEmail,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    // R92-B: who owns the workspace, for the operator's exemption.
    workspaceMember: { findMany: async () => m.owners.map((owner) => ({ ...owner })) },
    workspace: {
      findUnique: async () => (m.row ? { ...m.row } : null),
      updateMany: async ({ where, data }: { where: { stripeCustomerId: null }; data: Partial<Row> }) => {
        m.writes.push({ where, data });
        if (!m.row || m.row.stripeCustomerId !== where.stripeCustomerId) return { count: 0 };
        m.row = { ...m.row, ...data };
        return { count: 1 };
      },
      // R5-security L2: who pays, recorded once the session is made.
      update: async (args: unknown) => {
        m.order.push("record payer");
        m.payerWrites.push(args);
        return {};
      },
    },
  },
}));

import { paysForPlan, planState } from "@/lib/billing";
import { NO_PLAN_YET_LABEL, planSectionLabel } from "@/components/planSectionView";

import { StripeApiError } from "./stripeApi";
import { CHECKOUT_MESSAGES, openPortal, startCheckout } from "./checkout";

const ENV = {
  BILLING_ENABLED: "true",
  STRIPE_SECRET_KEY: "sk_test_example",
  STRIPE_WEBHOOK_SECRET: "whsec_example",
  STRIPE_PRICE_STARTER: "price_example_starter",
  STRIPE_PRICE_GROWTH: "price_example_growth",
};
const NOW = new Date("2026-11-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const BASE = "https://app.example";

const input = (plan: "starter" | "growth" | "pro" = "starter") => ({
  workspaceId: "ws_1",
  ownerEmail: "owner@example.com",
  plan,
  now: NOW,
  baseUrl: BASE,
});

function trialRow(overrides: Partial<Row> = {}): Row {
  return {
    billingExempt: false,
    plan: null,
    planStatus: null,
    trialEndsAt: new Date(NOW.getTime() + 10 * DAY),
    currentPeriodEnd: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    ...overrides,
  };
}

beforeEach(() => {
  m.row = trialRow();
  m.owners = [{ user: { email: "owner@example.com", emailVerifiedAt: NOW } }];
  m.writes = [];
  m.payerWrites = [];
  m.createCustomer.mockReset();
  m.createCustomer.mockResolvedValue({ id: "cus_1" });
  m.createCheckoutSession.mockReset();
  m.createCheckoutSession.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" });
  m.createPortalSession.mockReset();
  m.createPortalSession.mockResolvedValue({ id: "bps_1", url: "https://billing.stripe.com/p/session/x" });
  m.listCustomerSubscriptions.mockReset();
  m.listCustomerSubscriptions.mockResolvedValue([]);
  m.order = [];
  m.listCheckoutSessions.mockReset();
  m.listCheckoutSessions.mockResolvedValue([]);
  m.expireCheckoutSession.mockReset();
  m.expireCheckoutSession.mockImplementation(async (id: string) => {
    m.order.push(`expire:${id}`);
    return { id, status: "expired" };
  });
  for (const fn of Object.values(m.logger)) fn.mockReset();
  m.updateCustomerEmail.mockReset();
  m.updateCustomerEmail.mockImplementation(async (id: string) => {
    m.order.push("customer email");
    return { id };
  });
});

describe("startCheckout", () => {
  // R5-security L2: the person who starts the checkout is the one who pays:
  // starting one expires every other open session, and none starts while a
  // plan is live, so the last starter is the only one who can have paid.
  it("records the owner who starts the checkout as the workspace's payer, once the session is made", async () => {
    m.createCheckoutSession.mockImplementation(async () => {
      m.order.push("session");
      return { id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" };
    });
    await startCheckout({ ...input(), ownerUserId: "user-1" }, ENV);
    expect(m.payerWrites).toEqual([{ where: { id: "ws_1" }, data: { billingUserId: "user-1" } }]);
    expect(m.order).toEqual(["session", "record payer"]);
  });

  // R6-new-customer L2: the customer keeps the first payer's email, so
  // receipts would go to the person who no longer pays.
  describe("when the payer changes", () => {
    beforeEach(() => {
      m.createCheckoutSession.mockImplementation(async () => {
        m.order.push("session");
        return { id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" };
      });
    });

    it("sets the existing customer's email to the new payer before the session is made", async () => {
      m.row = trialRow({ stripeCustomerId: "cus_1", billingUserId: "user-old" });
      await startCheckout({ ...input(), ownerEmail: "second@example.com", ownerUserId: "user-2" }, ENV);
      expect(m.updateCustomerEmail).toHaveBeenCalledWith(
        "cus_1",
        "second@example.com",
        expect.stringMatching(/^vs-customer-email-cus_1-[0-9a-f]{16}-\d+$/),
        ENV,
      );
      expect(m.order).toEqual(["customer email", "session", "record payer"]);
    });

    it("also when no payer was recorded before", async () => {
      m.row = trialRow({ stripeCustomerId: "cus_1", billingUserId: null });
      await startCheckout({ ...input(), ownerUserId: "user-2" }, ENV);
      expect(m.updateCustomerEmail).toHaveBeenCalledTimes(1);
    });

    it("leaves it for the same payer, and for a customer made just now with the payer's email", async () => {
      m.row = trialRow({ stripeCustomerId: "cus_1", billingUserId: "user-1" });
      await startCheckout({ ...input(), ownerUserId: "user-1" }, ENV);
      m.row = trialRow({ stripeCustomerId: null });
      await startCheckout({ ...input(), ownerUserId: "user-2" }, ENV);
      expect(m.updateCustomerEmail).not.toHaveBeenCalled();
    });

    it("starts no session when Stripe refuses the new email, so no receipt goes astray", async () => {
      m.row = trialRow({ stripeCustomerId: "cus_1", billingUserId: "user-old" });
      m.updateCustomerEmail.mockRejectedValue(new StripeApiError("Stripe answered 500", 500));
      await expect(startCheckout({ ...input(), ownerUserId: "user-2" }, ENV)).resolves.toEqual({
        ok: false,
        status: 502,
        error: CHECKOUT_MESSAGES.stripeDown,
      });
      expect(m.createCheckoutSession).not.toHaveBeenCalled();
      expect(m.payerWrites).toEqual([]);
    });
  });

  it("records no payer when no session is made, or when no user is named", async () => {
    m.createCheckoutSession.mockRejectedValue(new StripeApiError("Stripe answered 500", 500));
    await startCheckout({ ...input(), ownerUserId: "user-1" }, ENV);
    m.createCheckoutSession.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" });
    await startCheckout(input(), ENV);
    expect(m.payerWrites).toEqual([]);
  });

  it("creates the customer, saves it, then a subscription session with the reference, metadata and trial end", async () => {
    const result = await startCheckout(input(), ENV);
    expect(result).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_1" });

    expect(m.createCustomer).toHaveBeenCalledWith(
      { workspaceId: "ws_1", email: "owner@example.com" },
      "vs-customer-ws_1",
      ENV,
    );
    expect(m.writes).toEqual([{ where: { id: "ws_1", stripeCustomerId: null }, data: { stripeCustomerId: "cus_1" } }]);

    const [session, key] = m.createCheckoutSession.mock.calls[0];
    expect(session).toEqual({
      customer: "cus_1",
      priceId: "price_example_starter",
      workspaceId: "ws_1",
      trialEnd: Math.floor((NOW.getTime() + 10 * DAY) / 1000),
      // R7-new-customer L1: back through /go, to the workspace that was paid for.
      successUrl: `https://app.example/go?w=ws_1&to=${encodeURIComponent("/settings?billing=success#plan")}`,
      cancelUrl: `https://app.example/go?w=ws_1&to=${encodeURIComponent("/settings#plan")}`,
    });
    expect(key).toMatch(/^vs-checkout-ws_1-starter-n0-[0-9a-f]{16}-\d+$/);
  });

  it("writes nothing to the plan columns", async () => {
    await startCheckout(input(), ENV);
    for (const write of m.writes as Array<{ data: Record<string, unknown> }>) {
      expect(Object.keys(write.data)).toEqual(["stripeCustomerId"]);
    }
  });

  it("a second click uses the saved customer and the same idempotency key", async () => {
    await startCheckout(input(), ENV);
    await startCheckout(input(), ENV);
    expect(m.createCustomer).toHaveBeenCalledTimes(1);
    expect(m.listCustomerSubscriptions).toHaveBeenCalledWith("cus_1", ENV);
    expect(m.createCheckoutSession.mock.calls[0][1]).toBe(m.createCheckoutSession.mock.calls[1][1]);
  });

  it("when another request saved a customer first, uses that one", async () => {
    m.createCustomer.mockImplementation(async () => {
      m.row = { ...m.row!, stripeCustomerId: "cus_first" };
      return { id: "cus_1" };
    });
    await startCheckout(input(), ENV);
    expect(m.createCheckoutSession.mock.calls[0][0].customer).toBe("cus_first");
  });

  it("leaves the trial out when it ends in less than 48 hours (and a margin)", async () => {
    m.row = trialRow({ trialEndsAt: new Date(NOW.getTime() + 2 * DAY) });
    await startCheckout(input(), ENV);
    expect(m.createCheckoutSession.mock.calls[0][0].trialEnd).toBeNull();

    m.row = trialRow({ trialEndsAt: new Date(NOW.getTime() + 2 * DAY + 2 * 60 * 60 * 1000) });
    await startCheckout(input(), ENV);
    expect(m.createCheckoutSession.mock.calls[1][0].trialEnd).not.toBeNull();
  });

  it("an ended trial passes no trial end", async () => {
    m.row = trialRow({ trialEndsAt: new Date(NOW.getTime() - DAY) });
    await startCheckout(input(), ENV);
    expect(m.createCheckoutSession.mock.calls[0][0].trialEnd).toBeNull();
  });

  it("refuses a plan with no price, before any call", async () => {
    expect(await startCheckout(input("pro"), ENV)).toEqual({ ok: false, status: 400, error: CHECKOUT_MESSAGES.notOffered });
    expect(m.createCustomer).not.toHaveBeenCalled();
  });

  it("refuses a workspace exempt by its flag", async () => {
    m.row = trialRow({ billingExempt: true });
    expect(await startCheckout(input(), ENV)).toEqual({ ok: false, status: 409, error: "This workspace is billed by invoice." });
    expect(m.createCustomer).not.toHaveBeenCalled();
  });

  // R92-B: the operator's own workspaces made while billing was off carry no flag.
  it("refuses a workspace an operator owns, flag or not, with the same sentence and before any Stripe call", async () => {
    const OPS = { ...ENV, ADMIN_EMAILS: "ops@example.com" };
    m.owners = [
      { user: { email: "client@example.com", emailVerifiedAt: NOW } },
      { user: { email: "ops@example.com", emailVerifiedAt: NOW } },
    ];
    for (const row of [trialRow({ trialEndsAt: null }), trialRow(), trialRow({ plan: "starter", planStatus: "canceled" })]) {
      m.row = row;
      expect(await startCheckout(input(), OPS)).toEqual({ ok: false, status: 409, error: "This workspace is billed by invoice." });
    }
    expect(m.createCustomer).not.toHaveBeenCalled();
    expect(m.listCustomerSubscriptions).not.toHaveBeenCalled();
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
    // An unconfirmed address on the list is not the operator (lib/operator.ts).
    m.owners = [{ user: { email: "ops@example.com", emailVerifiedAt: null } }];
    m.row = trialRow();
    expect((await startCheckout(input(), OPS)).ok).toBe(true);
  });

  it("lets a workspace exempt only by having no plan and no trial buy a plan, without a trial", async () => {
    m.row = trialRow({ trialEndsAt: null });
    const result = await startCheckout(input(), ENV);
    expect(result.ok).toBe(true);
    expect(m.createCheckoutSession.mock.calls[0][0].trialEnd).toBeNull();
  });

  it("refuses a workspace whose stored subscription is live", async () => {
    for (const planStatus of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
      m.row = trialRow({ plan: "starter", planStatus, stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" });
      expect(await startCheckout(input(), ENV), planStatus).toEqual({
        ok: false,
        status: 409,
        error: "Use Manage plan to change it.",
      });
    }
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("refuses when Stripe has a live subscription the webhook has not written yet", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.listCustomerSubscriptions.mockResolvedValue([{ id: "sub_1", status: "active" }]);
    expect(await startCheckout(input(), ENV)).toMatchObject({ ok: false, status: 409 });
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("lets a workspace whose plan was canceled choose again", async () => {
    m.row = trialRow({ plan: "starter", planStatus: "canceled", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" });
    m.listCustomerSubscriptions.mockResolvedValue([{ id: "sub_1", status: "canceled" }]);
    expect((await startCheckout(input("growth"), ENV)).ok).toBe(true);
  });

  it("a Stripe failure answers 502 with a plain sentence and logs no secret", async () => {
    m.createCheckoutSession.mockRejectedValue(new StripeApiError("Stripe answered 500", 500));
    const result = await startCheckout(input(), ENV);
    expect(result).toEqual({ ok: false, status: 502, error: CHECKOUT_MESSAGES.stripeDown });
    expect(JSON.stringify(m.logger.error.mock.calls)).not.toContain("sk_test_example");
  });

  it("a missing workspace answers 404", async () => {
    m.row = null;
    expect(await startCheckout(input(), ENV)).toMatchObject({ ok: false, status: 404 });
  });
});

/**
 * R92-B: ids written under the sandbox keys name nothing under the live ones.
 * Stripe's resource_missing for the stored customer makes it a new customer;
 * every other error keeps the 502.
 */
describe("a stored customer Stripe no longer has", () => {
  const missing = () => new StripeApiError("Stripe answered 400 (resource_missing)", 400, "resource_missing", "invalid_request_error");

  beforeEach(() => {
    m.row = trialRow({ stripeCustomerId: "cus_sandbox", stripeSubscriptionId: "sub_sandbox", planStatus: "canceled", plan: "starter" });
    m.createCustomer.mockResolvedValue({ id: "cus_live" });
  });

  it("clears both stored ids, guarded on the missing customer, then checks out as a new customer", async () => {
    m.listCustomerSubscriptions.mockImplementation(async (customer: string) => {
      if (customer === "cus_sandbox") throw missing();
      return [];
    });
    const result = await startCheckout(input(), ENV);
    expect(result).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_1" });
    expect(m.writes[0]).toEqual({
      where: { id: "ws_1", stripeCustomerId: "cus_sandbox" },
      data: FORGET_CUSTOMER,
    });
    expect(m.writes[1]).toEqual({ where: { id: "ws_1", stripeCustomerId: null }, data: { stripeCustomerId: "cus_live" } });
    expect(m.writes).toHaveLength(2);
    // A key of its own, so a customer deleted at Stripe within a day is not replayed.
    expect(m.createCustomer.mock.calls[0][1]).toBe("vs-customer-ws_1-replaces-cus_sandbox");
    expect(m.createCheckoutSession.mock.calls[0][0].customer).toBe("cus_live");
    expect(m.updateCustomerEmail).not.toHaveBeenCalled();
  });

  it("any other Stripe error reading the customer keeps the 502 and writes nothing", async () => {
    for (const error of [
      new StripeApiError("Stripe answered 500", 500),
      new StripeApiError("Stripe answered 400 (parameter_invalid_empty)", 400, "parameter_invalid_empty"),
      new StripeApiError("Stripe answered 404", 404),
    ]) {
      m.listCustomerSubscriptions.mockRejectedValueOnce(error);
      expect(await startCheckout(input(), ENV)).toEqual({ ok: false, status: 502, error: CHECKOUT_MESSAGES.stripeDown });
    }
    expect(m.writes).toEqual([]);
    expect(m.createCustomer).not.toHaveBeenCalled();
  });

  it("resource_missing from a later call (the price, a session) is not the customer: 502, nothing cleared", async () => {
    m.listCustomerSubscriptions.mockResolvedValue([]);
    m.createCheckoutSession.mockRejectedValue(missing());
    expect(await startCheckout(input(), ENV)).toEqual({ ok: false, status: 502, error: CHECKOUT_MESSAGES.stripeDown });
    expect(m.writes).toEqual([]);
    expect(m.row?.stripeCustomerId).toBe("cus_sandbox");
  });
});

/** Fix round 1: an abandoned Checkout page paid later, or two tabs, would make a second subscription. */
describe("open Checkout sessions are expired first", () => {
  beforeEach(() => {
    m.createCheckoutSession.mockImplementation(async () => {
      m.order.push("create");
      return { id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new" };
    });
  });

  it("expires each of the customer's open sessions, then creates the new one", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.listCheckoutSessions.mockResolvedValue([
      { id: "cs_a", status: "open" },
      { id: "cs_b", status: "open" },
    ]);
    expect((await startCheckout(input(), ENV)).ok).toBe(true);
    expect(m.listCheckoutSessions).toHaveBeenCalledWith("cus_1", ENV);
    expect(m.order).toEqual(["expire:cs_a", "expire:cs_b", "create"]);
    expect(m.expireCheckoutSession).toHaveBeenCalledWith("cs_a", "vs-expire-cs_a", ENV);
  });

  it("checks a new customer too", async () => {
    await startCheckout(input(), ENV);
    expect(m.listCheckoutSessions).toHaveBeenCalledWith("cus_1", ENV);
  });

  it("a second click expires the first page and gets a new one, not the expired one back", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    await startCheckout(input(), ENV);
    m.listCheckoutSessions.mockResolvedValue([{ id: "cs_new", status: "open" }]);
    await startCheckout(input(), ENV);
    const [first, second] = m.createCheckoutSession.mock.calls.map((call) => call[1]);
    expect(first).not.toBe(second);
  });

  it("two clicks that both find nothing open share one key, so Stripe makes one session", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    await startCheckout(input(), ENV);
    await startCheckout(input(), ENV);
    const [first, second] = m.createCheckoutSession.mock.calls.map((call) => call[1]);
    expect(first).toBe(second);
  });

  it("an expire Stripe refuses stops before a new session is made", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.listCheckoutSessions.mockResolvedValue([{ id: "cs_a", status: "open" }]);
    m.expireCheckoutSession.mockRejectedValue(new StripeApiError("Stripe answered 400", 400));
    expect(await startCheckout(input(), ENV)).toMatchObject({ ok: false, status: 502 });
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
  });
});

/**
 * Fix round 2: Stripe replays a saved answer for a repeated idempotency key,
 * so the key must change whenever the sessions Stripe holds have changed.
 * This fake keeps the customer's sessions and Stripe's idempotency store.
 */
describe("idempotency keys never replay an expired session", () => {
  let sessions: Array<{ id: string; status: string }>;
  let saved: Map<string, { id: string; url: string }>;
  let failNextCreate: boolean;

  beforeEach(() => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    sessions = [];
    saved = new Map();
    failNextCreate = false;
    m.listCheckoutSessions.mockImplementation(async () => sessions.map((s) => ({ ...s })));
    m.expireCheckoutSession.mockImplementation(async (id: string) => {
      const session = sessions.find((s) => s.id === id)!;
      session.status = "expired";
      return { ...session };
    });
    m.createCheckoutSession.mockImplementation(async (_args: unknown, key: string) => {
      const replay = saved.get(key);
      if (replay) return replay;
      if (failNextCreate) {
        failNextCreate = false;
        throw new StripeApiError("Stripe answered 500", 500);
      }
      const id = `cs_${sessions.length + 1}`;
      sessions.unshift({ id, status: "open" });
      const answer = { id, url: `https://checkout.stripe.com/c/pay/${id}` };
      saved.set(key, answer);
      return answer;
    });
  });

  const statusOf = (url: string) => sessions.find((s) => url.endsWith(s.id))?.status;

  it("click, then click again with the first still open: the first is expired and the second is new", async () => {
    const first = await startCheckout(input(), ENV);
    const second = await startCheckout(input(), ENV);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.url).not.toBe(first.url);
    expect(statusOf(first.url)).toBe("expired");
    expect(statusOf(second.url)).toBe("open");
    const [k1, k2] = m.createCheckoutSession.mock.calls.map((call) => call[1]);
    expect(k1).not.toBe(k2);
  });

  it("click; click that expires it and whose create fails; click: ends on a live session", async () => {
    await startCheckout(input(), ENV);
    failNextCreate = true;
    expect((await startCheckout(input(), ENV)).ok).toBe(false);
    const third = await startCheckout(input(), ENV);
    expect(third.ok).toBe(true);
    if (third.ok) expect(statusOf(third.url)).toBe("open");
  });

  it("a plain double click within a second creates one session", async () => {
    // Both requests list before either creates.
    const [a, b] = await Promise.all([startCheckout(input(), ENV), startCheckout(input(), ENV)]);
    expect(a.ok && b.ok && a.url === b.url).toBe(true);
    expect(sessions).toHaveLength(1);
  });
});

/** Fix round 2: a session paid a moment ago cannot be expired; that is not a Stripe outage. */
describe("an expire that fails because the session was just paid", () => {
  beforeEach(() => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.listCheckoutSessions.mockResolvedValue([{ id: "cs_a", status: "open" }]);
    m.expireCheckoutSession.mockRejectedValue(new StripeApiError("Stripe answered 400", 400));
  });

  it("checks the subscriptions again; with one live, says the plan is on its way", async () => {
    m.listCustomerSubscriptions.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "sub_1", status: "active" }]);
    expect(await startCheckout(input(), ENV)).toEqual({
      ok: false,
      status: 409,
      error: "You already have a plan. It appears here within a minute.",
    });
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("with none live, it is the plain Stripe sentence", async () => {
    expect(await startCheckout(input(), ENV)).toEqual({ ok: false, status: 502, error: CHECKOUT_MESSAGES.stripeDown });
  });
});

describe("several price ids per plan (fix round 7)", () => {
  it("checkout uses the first id of the plan's list", async () => {
    await startCheckout(input("growth"), { ...ENV, STRIPE_PRICE_GROWTH: "price_example_growth_new, price_example_growth_old" });
    expect(m.createCheckoutSession.mock.calls[0][0].priceId).toBe("price_example_growth_new");
  });

  it("an id listed under two plans is logged once for the request and never used", async () => {
    const env = { ...ENV, STRIPE_PRICE_STARTER: "price_example_shared, price_example_starter", STRIPE_PRICE_GROWTH: "price_example_shared" };
    await startCheckout(input("starter"), env);
    expect(m.createCheckoutSession.mock.calls[0][0].priceId).toBe("price_example_starter");
    expect(m.logger.error.mock.calls.filter(([message]) => String(message).includes("two plans"))).toHaveLength(1);
  });
});

describe("openPortal", () => {
  it("returns the portal address for the workspace's customer", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    const result = await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV);
    expect(result).toEqual({ ok: true, url: "https://billing.stripe.com/p/session/x" });
    const [args, key] = m.createPortalSession.mock.calls[0];
    // R8-security L3: back through /go, so another tab's workspace switch can't land it elsewhere.
    expect(args).toEqual({
      customer: "cus_1",
      returnUrl: `https://app.example/go?w=ws_1&to=${encodeURIComponent("/settings#plan")}`,
    });
    expect(key).toMatch(/^vs-portal-ws_1-\d+$/);
  });

  it("refuses when the workspace has no customer", async () => {
    expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toEqual({
      ok: false,
      status: 409,
      error: CHECKOUT_MESSAGES.noCustomer,
    });
    expect(m.createPortalSession).not.toHaveBeenCalled();
  });

  it("a Stripe failure answers 502", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.createPortalSession.mockRejectedValue(new StripeApiError("Stripe could not be reached (TypeError)", 0));
    expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toMatchObject({ ok: false, status: 502 });
  });

  // R92-B: a customer stored under the sandbox keys, read under the live ones.
  it("when Stripe has no such customer, clears the stored ids and answers as for a workspace with no customer", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_sandbox", stripeSubscriptionId: "sub_sandbox" });
    m.createPortalSession.mockRejectedValue(
      new StripeApiError("Stripe answered 400 (resource_missing)", 400, "resource_missing", "invalid_request_error"),
    );
    expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toEqual({
      ok: false,
      status: 409,
      error: CHECKOUT_MESSAGES.noCustomer,
    });
    expect(m.writes).toEqual([
      { where: { id: "ws_1", stripeCustomerId: "cus_sandbox" }, data: FORGET_CUSTOMER },
    ]);
  });

  // R92-B fix round 1: a plan the sandbox's webhook wrote, still marked active
  // and paid, names a customer the live keys cannot see. Checkout sends the
  // owner to Manage plan without asking Stripe; Manage plan clears it.
  describe("a stored active sandbox plan", () => {
    const sandboxPlan = (trialEndsAt: Date | null) =>
      trialRow({
        plan: "growth",
        planStatus: "active",
        currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
        planEndsAt: null,
        planPaidAt: new Date(NOW.getTime() - 10 * DAY),
        stripeCustomerId: "cus_sandbox",
        stripeSubscriptionId: "sub_sandbox",
        trialEndsAt,
      });
    const missing = () => new StripeApiError("Stripe answered 400 (resource_missing)", 400, "resource_missing", "invalid_request_error");

    it("checkout refuses it without a Stripe call, with a sentence that sends the owner to Manage plan", async () => {
      m.row = sandboxPlan(null);
      expect(await startCheckout(input(), ENV)).toEqual({ ok: false, status: 409, error: "Use Manage plan to change it." });
      expect(m.listCustomerSubscriptions).not.toHaveBeenCalled();
      expect(m.writes).toEqual([]);
    });

    it("Manage plan clears the plan columns and keeps the trial date: no plan yet, not paying", async () => {
      const ON = { ...ENV, BILLING_ENABLED: "true" };
      m.row = sandboxPlan(null);
      expect(paysForPlan(m.row, NOW)).toBe(true);
      m.createPortalSession.mockRejectedValue(missing());
      expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toMatchObject({ status: 409 });
      expect(m.row).toMatchObject({ ...FORGET_CUSTOMER, trialEndsAt: null });
      expect(paysForPlan(m.row!, NOW)).toBe(false);
      expect(planSectionLabel("owner", m.row!, NOW, ON)).toBe(NO_PLAN_YET_LABEL);

      // With a trial date, the trial is what is left.
      const trialEnd = new Date(NOW.getTime() + 5 * DAY);
      m.row = sandboxPlan(trialEnd);
      m.writes = [];
      await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV);
      expect(m.row).toMatchObject({ ...FORGET_CUSTOMER, trialEndsAt: trialEnd });
      expect(paysForPlan(m.row!, NOW)).toBe(false);
      expect(planState(m.row!, NOW)).toBe("trial");
      expect(planSectionLabel("owner", m.row!, NOW, ON)).toMatch(/^Free trial until /);
    });

    it("any other Stripe error clears nothing", async () => {
      m.row = sandboxPlan(null);
      const before = { ...m.row };
      m.createPortalSession.mockRejectedValue(new StripeApiError("Stripe answered 503", 503));
      expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toMatchObject({ status: 502 });
      expect(m.writes).toEqual([]);
      expect(m.row).toEqual(before);
    });
  });

  it("any other Stripe error keeps the 502 and clears nothing", async () => {
    m.row = trialRow({ stripeCustomerId: "cus_1" });
    m.createPortalSession.mockRejectedValue(new StripeApiError("Stripe answered 400 (parameter_invalid_empty)", 400, "parameter_invalid_empty"));
    expect(await openPortal({ workspaceId: "ws_1", now: NOW, baseUrl: BASE }, ENV)).toMatchObject({ ok: false, status: 502 });
    expect(m.writes).toEqual([]);
  });
});

// P1: a yearly checkout.
describe("startCheckout with an interval", () => {
  const YEARLY_ENV = { ...ENV, STRIPE_PRICE_STARTER_YEARLY: "price_test_starter_year" };

  it("uses the yearly price id for interval year, with its own idempotency key", async () => {
    const result = await startCheckout({ ...input(), interval: "year" }, YEARLY_ENV);
    expect(result).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_1" });
    const [session, key] = m.createCheckoutSession.mock.calls[0];
    expect(session.priceId).toBe("price_test_starter_year");
    expect(key).toMatch(/^vs-checkout-ws_1-starter-year-n0-[0-9a-f]{16}-\d+$/);
  });

  it("no interval and interval month both use the monthly price, with today's key", async () => {
    await startCheckout(input(), YEARLY_ENV);
    await startCheckout({ ...input(), interval: "month" }, YEARLY_ENV);
    const [first, firstKey] = m.createCheckoutSession.mock.calls[0];
    const [second, secondKey] = m.createCheckoutSession.mock.calls[1];
    expect(first.priceId).toBe("price_example_starter");
    expect(second.priceId).toBe("price_example_starter");
    expect(firstKey).toMatch(/^vs-checkout-ws_1-starter-n0-/);
    expect(secondKey).toBe(firstKey);
  });

  it("refuses a yearly checkout for a plan without a yearly price, in a plain sentence, before reading anything", async () => {
    const result = await startCheckout({ ...input("growth"), interval: "year" }, YEARLY_ENV);
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "This plan has no yearly price. Choose it monthly, or choose another plan.",
    });
    expect(CHECKOUT_MESSAGES.noYearly).toBe("This plan has no yearly price. Choose it monthly, or choose another plan.");
    expect(m.createCustomer).not.toHaveBeenCalled();
    expect(m.createCheckoutSession).not.toHaveBeenCalled();
  });
});
