import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ workspaceFindUnique: vi.fn(), memberFindMany: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { workspace: { findUnique: db.workspaceFindUnique }, workspaceMember: { findMany: db.memberFindMany } },
}));
vi.mock("@/lib/rateLimit", () => ({ consumeFixedWindow: vi.fn() }));
vi.mock("@/server/notifications/email", () => ({ sendEmail: vi.fn() }));

import { PLANS } from "@/lib/plans";

import { getWorkspaceLimits } from "./workspaceUsage";

/** 21a: the usage checks read the plan columns in the same query, only with billing on. */

const LIMIT_SELECT = {
  name: true,
  limitPostsPerDay: true,
  limitXPostsPerMonth: true,
  limitYoutubeUploadsPerDay: true,
  limitStorageMb: true,
};
const ROW = {
  name: "Surf Co",
  limitPostsPerDay: null,
  limitXPostsPerMonth: null,
  limitYoutubeUploadsPerDay: null,
  limitStorageMb: null,
};

beforeEach(() => {
  db.workspaceFindUnique.mockReset();
  db.memberFindMany.mockReset();
  for (const name of ["LIMIT_POSTS_PER_DAY", "LIMIT_X_POSTS_PER_MONTH", "LIMIT_YOUTUBE_UPLOADS_PER_DAY", "LIMIT_STORAGE_MB"]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("BILLING_ENABLED", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getWorkspaceLimits", () => {
  it("with billing off, makes today's query", async () => {
    db.workspaceFindUnique.mockResolvedValue(ROW);
    await getWorkspaceLimits("ws-1");
    expect(db.workspaceFindUnique).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: LIMIT_SELECT });
  });

  it("with billing on, reads the plan columns too and resolves the plan's limits", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    db.workspaceFindUnique.mockResolvedValue({
      ...ROW,
      billingExempt: false,
      plan: "growth",
      planStatus: "active",
      trialEndsAt: null,
      currentPeriodEnd: null,
    });

    const limits = await getWorkspaceLimits("ws-1");

    expect(db.workspaceFindUnique).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      select: {
        ...LIMIT_SELECT,
        billingExempt: true,
        plan: true,
        planStatus: true,
        trialEndsAt: true,
        currentPeriodEnd: true,
        planPaidAt: true,
      },
    });
    expect(limits.postsPerDay).toBe(PLANS.growth.limits.postsPerDay);
    expect(limits.storageBytes).toBe(PLANS.growth.limits.storageMb * 1024 * 1024);
  });

  it("R93-F: billing on, an ended Growth plan with an operator among the owners gets an Exempt workspace's limits", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    const ended = { ...ROW, billingExempt: false, plan: "growth", planStatus: "canceled", trialEndsAt: null, currentPeriodEnd: null };
    db.workspaceFindUnique.mockResolvedValue({ ...ended, billingExempt: true });
    const exemptLimits = await getWorkspaceLimits("ws-1");

    db.workspaceFindUnique.mockResolvedValue(ended);
    db.memberFindMany.mockResolvedValue([{ user: { email: "owner@example.com", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") } }]);
    expect((await getWorkspaceLimits("ws-1")).postsPerDay).toBe(PLANS.growth.limits.postsPerDay);

    db.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") } }]);
    expect(await getWorkspaceLimits("ws-1")).toEqual(exemptLimits);
    expect(exemptLimits.postsPerDay).not.toBe(PLANS.growth.limits.postsPerDay);
  });
});
