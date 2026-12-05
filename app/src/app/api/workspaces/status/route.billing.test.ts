import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";

const { getWorkspaceContextMock, memberFindMany } = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  memberFindMany: vi.fn(),
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/db", () => ({ prisma: { workspaceMember: { findMany: memberFindMany } } }));

import { GET } from "./route";

/** R32: a read from a page drawn for `workspaceId` (the mock's own by default; null sends none). */
function req(workspaceId: string | null = "ws-1", query = ""): Request {
  const address = new URL(`http://localhost/api/workspaces/status${query}`);
  if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
  return new Request(address);
}

/** 21a: the banner's answer with billing on. Billing off: route.test.ts pins today's. */

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const CONFIRMED = { emailVerifiedAt: new Date("2026-12-01T00:00:00Z"), googleLinkedAt: null };

function context(
  role: "owner" | "member",
  billing: Record<string, unknown>,
  person: { emailVerifiedAt: Date | null; googleLinkedAt: Date | null } = CONFIRMED,
) {
  const base = makeWorkspaceContext({ role, email: "new@example.com" });
  return {
    ...base,
    user: { ...base.user, ...person },
    workspace: {
      ...base.workspace,
      billingExempt: false,
      plan: null,
      planStatus: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      ...billing,
    },
  };
}

beforeEach(() => {
  getWorkspaceContextMock.mockReset();
  memberFindMany.mockReset();
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("RESEND_API_KEY", "re_test_placeholder");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// R93-F fix round 3: an operator among the owners means billed by hand
// (exemptFromBilling), so no line tells the owner to choose a plan, as
// Settings, Plan says none is needed. The owners are read only when a trial
// line would show.
describe("GET /api/workspaces/status: an operator among the owners", () => {
  const VERIFIED = new Date("2026-11-01T00:00:00Z");
  const operator = [{ user: { email: "ops@example.com", emailVerifiedAt: VERIFIED } }];
  const ordinary = [{ user: { email: "owner@example.com", emailVerifiedAt: VERIFIED } }];
  beforeEach(() => vi.stubEnv("ADMIN_EMAILS", "ops@example.com"));

  it.each([
    ["the last 3 days of a trial", 2 * DAY],
    ["earlier in a trial", 10 * DAY],
  ])("%s: no trial line", async (_name, left) => {
    memberFindMany.mockResolvedValue(operator);
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + left) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
    expect(memberFindMany).toHaveBeenCalledTimes(1);
    expect(memberFindMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws-1", role: "owner" });
  });

  it("no operator among the owners: the trial lines as today", async () => {
    memberFindMany.mockResolvedValue(ordinary);
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }));
    expect((await (await GET(req())).json()).trialNotice).toMatch(/^Your free trial ends on /);
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + 10 * DAY) }));
    expect((await (await GET(req())).json()).trialDaysLeft).toBe("Free trial: 10 days left.");
  });

  it("an ended trial the context marks billed by hand: no block and no plan link", async () => {
    getWorkspaceContextMock.mockResolvedValue(
      context("owner", { trialEndsAt: new Date(NOW.getTime() - DAY), operatorOwned: true }),
    );
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
  });

  it("billing off: no owners query", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
    expect(memberFindMany).not.toHaveBeenCalled();
  });

  it("a member never sees the lines, so no owners query", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("member", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }));
    await GET(req());
    expect(memberFindMany).not.toHaveBeenCalled();
  });
});

describe("GET /api/workspaces/status with billing on", () => {
  it("gives the block's sentence for a workspace whose trial ended, owners with the plan link", async () => {
    const blockedMessage = `Your free trial has ended. Choose a plan in Settings to keep posting, or contact ${SUPPORT_EMAIL}.`;
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() - DAY) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage, planLink: true });
  });

  // R12-publishing L1: a member has no Settings, Plan, so the banner names who can choose a plan.
  it("gives a member who can choose a plan, for an ended trial and an ended plan, and no link", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("member", { trialEndsAt: new Date(NOW.getTime() - DAY) }));
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: `This workspace's free trial has ended. The workspace owner can choose a plan in Settings, Plan, or contact ${SUPPORT_EMAIL}.`,
    });
    getWorkspaceContextMock.mockResolvedValue(
      context("member", { plan: "growth", planStatus: "canceled", currentPeriodEnd: new Date(NOW.getTime() - 3 * DAY) }),
    );
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: `This workspace's plan has ended. The workspace owner can choose a plan in Settings, Plan, or contact ${SUPPORT_EMAIL}.`,
    });
  });

  it("gives owners the quieter line in the last 3 days of a trial", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }));
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: null,
      trialNotice: "Your free trial ends on December 12, 2026 (UTC). Choose a plan in Settings.",
    });
  });

  // R13-new-customer L1: the line is in the owner's own zone (User.timeZone), as the trial email.
  it("writes the trial's end in the owner's zone", async () => {
    const owner = context("owner", { trialEndsAt: new Date("2026-12-11T01:30:00Z") });
    getWorkspaceContextMock.mockResolvedValue({ ...owner, user: { ...owner.user, timeZone: "America/New_York" } });
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: null,
      trialNotice: "Your free trial ends on December 10, 2026, 8:30 PM EST. Choose a plan in Settings.",
    });
  });

  it("gives members nothing, and owners earlier in the trial the days left (S1 item 7)", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("member", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
    getWorkspaceContextMock.mockResolvedValue(context("member", { trialEndsAt: new Date(NOW.getTime() + 10 * DAY) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
    getWorkspaceContextMock.mockResolvedValue(context("owner", { trialEndsAt: new Date(NOW.getTime() + 10 * DAY) }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null, trialDaysLeft: "Free trial: 10 days left." });
  });

  it("gives an unconfirmed address the sentence, and says the link can be sent again", async () => {
    getWorkspaceContextMock.mockResolvedValue(
      context("owner", { trialEndsAt: new Date(NOW.getTime() + 2 * DAY) }, { emailVerifiedAt: null, googleLinkedAt: null }),
    );
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: "Confirm your email address (new@example.com) to start posting. If the link didn't arrive, press Send the link again at the top of the page.",
      emailUnconfirmed: true,
    });
  });

  it("says nothing about the address when the app cannot send email, or on a paid plan", async () => {
    const unconfirmed = { emailVerifiedAt: null, googleLinkedAt: null };
    vi.stubEnv("RESEND_API_KEY", undefined);
    getWorkspaceContextMock.mockResolvedValue(context("member", { trialEndsAt: new Date(NOW.getTime() + 5 * DAY) }, unconfirmed));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
    vi.stubEnv("RESEND_API_KEY", "re_test_placeholder");
    getWorkspaceContextMock.mockResolvedValue(
      context("member", { plan: "starter", planStatus: "active", currentPeriodEnd: new Date(NOW.getTime() + 5 * DAY) }, unconfirmed),
    );
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
  });

  it("gives the workspace's block, not the address, when both apply", async () => {
    getWorkspaceContextMock.mockResolvedValue(
      context("member", { trialEndsAt: new Date(NOW.getTime() - DAY) }, { emailVerifiedAt: null, googleLinkedAt: null }),
    );
    // R12-publishing L1: a member's sentence names who chooses a plan.
    expect(await (await GET(req())).json()).toEqual({
      blockedMessage: `This workspace's free trial has ended. The workspace owner can choose a plan in Settings, Plan, or contact ${SUPPORT_EMAIL}.`,
    });
  });

  it("says nothing about the address in an exempt workspace", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("owner", {}, { emailVerifiedAt: null, googleLinkedAt: null }));
    expect(await (await GET(req())).json()).toEqual({ blockedMessage: null });
  });
});
