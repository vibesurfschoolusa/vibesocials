import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// R58 pages-a-2 L2: the operator pages said "(1 need reconnecting)".
// R85-S item 1: they name the platforms instead of counting them.

const h = vi.hoisted(() => ({ getOperator: vi.fn(), checkAdminRateLimit: vi.fn(), list: vi.fn(), detail: vi.fn() }));
vi.mock("@/lib/operator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/operator")>()),
  getOperator: h.getOperator,
  checkAdminRateLimit: h.checkAdminRateLimit,
}));
vi.mock("@/server/admin/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/admin/queries")>()),
  listAdminWorkspaces: h.list,
  getAdminWorkspaceDetail: h.detail,
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/server/billing/adminStripeLinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/billing/adminStripeLinks")>()),
  stripeLinkFlags: async () => ({ hasCustomer: false, hasSubscription: false }),
}));
// The forms are client components that need the app router; this test reads only the page's text.
vi.mock("./workspaces/[id]/admin-controls", () => ({
  AdminBillingControls: () => null,
  AdminLimitsForm: () => null,
  AdminPauseControls: () => null,
  AdminDisconnectControls: () => null,
  AdminStripeLinkControls: () => null,
}));

import AdminPage from "./page";
import AdminWorkspacePage from "./workspaces/[id]/page";

const row = (reconnectPlatforms: string[]) => ({
  id: "ws-1",
  name: "Surf Co",
  createdAt: new Date("2026-11-01T00:00:00Z"),
  ownerEmails: ["owner@example.com"],
  memberCount: 1,
  platforms: ["instagram", "x"],
  reconnectPlatforms,
  published30d: 0,
  failed30d: 0,
  storageBytes: 0,
  pausedAt: null,
  planState: "exempt",
});

const detail = (reconnectPlatforms: string[]) => ({
  workspace: row(reconnectPlatforms),
  pausedReason: null,
  billing: {
    enabled: false,
    state: "exempt",
    billingExempt: true,
    plan: null,
    planStatus: null,
    trialEndsAt: null,
    currentPeriodEnd: null,
  },
  overrides: { limitPostsPerDay: null, limitXPostsPerMonth: null, limitYoutubeUploadsPerDay: null, limitStorageMb: null },
  effectiveLimits: { postsPerDay: 20, xPostsPerMonth: 30, youtubeUploadsPerDay: 10, storageBytes: 1 },
  defaultLimits: { postsPerDay: 20, xPostsPerMonth: 30, youtubeUploadsPerDay: 10, storageBytes: 1 },
  usage: null,
  actions: [],
  failures: [],
  peopleUsage: [],
  connections: [],
  members: [],
  uploadLinks: [],
});

const pages = [
  [
    "the workspace list",
    (names: string[]) => {
      h.list.mockResolvedValue({ rows: [row(names)], hasNextPage: false });
      return AdminPage({ searchParams: Promise.resolve({}) });
    },
  ],
  [
    "one workspace",
    (names: string[]) => {
      h.detail.mockResolvedValue(detail(names));
      return AdminWorkspacePage({ params: Promise.resolve({ id: "ws-1" }) });
    },
  ],
] as const;

beforeEach(() => {
  h.getOperator.mockResolvedValue({ userId: "op-1", email: "ops@example.com" });
  h.checkAdminRateLimit.mockResolvedValue({ allowed: true });
  h.list.mockReset();
  h.detail.mockReset();
});

describe("the operator pages name the connections to reconnect, in words that agree", () => {
  it.each(pages)("%s: Instagram needs reconnecting", async (_name, load) => {
    const html = renderToStaticMarkup((await load(["instagram"])) as ReactElement);
    expect(html).toContain("(Instagram needs reconnecting)");
  });

  it.each(pages)("%s: Instagram and X need reconnecting", async (_name, load) => {
    const html = renderToStaticMarkup((await load(["instagram", "x"])) as ReactElement);
    expect(html).toContain("(Instagram and X need reconnecting)");
  });

  it.each(pages)("%s: nothing to reconnect says nothing", async (_name, load) => {
    const html = renderToStaticMarkup((await load([])) as ReactElement);
    expect(html).not.toContain("reconnecting");
  });
});
