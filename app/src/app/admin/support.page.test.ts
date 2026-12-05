import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R85-S: what the operator needs to answer support from the two admin pages:
 * why recent posts failed, each owner's usage today, that the plan column is
 * not enforced with billing off, and a disconnect in the actions list.
 */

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
vi.mock("./workspaces/[id]/admin-controls", () => ({
  AdminBillingControls: () => null,
  AdminLimitsForm: () => null,
  AdminPauseControls: () => null,
  AdminDisconnectControls: () => null,
  AdminStripeLinkControls: () => null,
}));

import AdminPage from "./page";
import AdminWorkspacePage from "./workspaces/[id]/page";

const row = {
  id: "ws-1",
  name: "Surf Co",
  createdAt: new Date("2026-11-01T00:00:00Z"),
  ownerEmails: ["owner@example.com"],
  memberCount: 1,
  platforms: ["instagram", "x"],
  reconnectPlatforms: [],
  published30d: 0,
  failed30d: 2,
  storageBytes: 0,
  pausedAt: null,
  planState: "ended",
};

function detail(extra: Record<string, unknown> = {}) {
  return {
    workspace: row,
    pausedReason: null,
    billing: {
      enabled: false,
      state: "ended",
      billingExempt: false,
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
    ...extra,
  };
}

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

async function workspacePage(extra: Record<string, unknown> = {}): Promise<string> {
  h.detail.mockResolvedValue(detail(extra));
  return text(renderToStaticMarkup((await AdminWorkspacePage({ params: Promise.resolve({ id: "ws-1" }) })) as ReactElement));
}

beforeEach(() => {
  h.getOperator.mockResolvedValue({ userId: "op-1", email: "ops@example.com" });
  h.checkAdminRateLimit.mockResolvedValue({ allowed: true });
  h.list.mockReset();
  h.detail.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the workspace list's plan column", () => {
  it("with billing off, says nothing is enforced", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    h.list.mockResolvedValue({ rows: [row], hasNextPage: false });
    const html = text(renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement));
    expect(html).toContain("Billing is off. Nothing is enforced.");
  });

  it("with billing on, does not", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    h.list.mockResolvedValue({ rows: [row], hasNextPage: false });
    const html = text(renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement));
    expect(html).not.toContain("Nothing is enforced");
  });
});

// R88-N item 4: the counts are posts as Needs you counts them, so the label says "had a problem".
describe("the 30-day post counts", () => {
  it("are labelled published and had a problem, on the list and the workspace page", async () => {
    h.list.mockResolvedValue({ rows: [row], hasNextPage: false });
    const html = text(renderToStaticMarkup((await AdminPage({ searchParams: Promise.resolve({}) })) as ReactElement));
    expect(html).toContain("Published / had a problem (30 days) 0 / 2");
    expect(await workspacePage()).toContain("Published / had a problem (30 days)");
  });
});

describe("the workspace page's recent failures", () => {
  it("shows each one's time (UTC), platform, error code, post and whether Retry was used", async () => {
    const page = await workspacePage({
      failures: [
        { postJobId: "job-1", platform: "x", errorCode: "RATE_LIMITED", failedAt: new Date("2026-11-09T08:05:00Z"), retried: true },
        { postJobId: "job-2", platform: "youtube", errorCode: null, failedAt: new Date("2026-11-08T07:00:00Z"), retried: false },
      ],
    });
    expect(page).toContain("Recent failed posts");
    expect(page).toContain("2026-11-09 08:05 UTC X RATE_LIMITED job-1 Yes");
    expect(page).toContain("2026-11-08 07:00 UTC YouTube No code job-2 No");
  });

  it("says when there is none", async () => {
    expect(await workspacePage()).toContain("No failed post in this workspace.");
  });
});

describe("the workspace page's usage per person today", () => {
  it("shows each owner's AI calls and upload bytes against the daily limits", async () => {
    const page = await workspacePage({
      peopleUsage: [
        {
          email: "owner@example.com",
          aiCalls: 12,
          uploadBytes: 3 * 1024 * 1024 * 1024,
          aiLimit: 400,
          uploadLimitBytes: 20 * 1024 * 1024 * 1024,
          smallAllowance: false,
        },
      ],
    });
    expect(page).toContain("owner@example.com");
    // The counters run across workspaces; the limit is the one calls made here meet.
    expect(page).toContain("AI calls today: 12 of 400 for calls made here (the count covers every workspace they own).");
    expect(page).toContain(
      "Uploads today: 3.0 GB of 20.0 GB for uploads made here (the count covers every workspace they upload to).",
    );
    expect(page).not.toContain("Email not confirmed");
  });

  // R85 lead: checkWorkspaceAiQuota keeps no per-person AI counter where an operator owns the workspace.
  it("says an operator's workspace has no per-person AI limit instead of a limit nobody meets", async () => {
    const page = await workspacePage({
      peopleUsage: [
        {
          email: "owner@example.com",
          aiCalls: 0,
          uploadBytes: 0,
          aiLimit: null,
          uploadLimitBytes: 20 * 1024 * 1024 * 1024,
          smallAllowance: false,
        },
      ],
    });
    expect(page).toContain("AI calls made here have no per-person limit: an operator owns this workspace.");
    expect(page).not.toContain("AI calls today:");
  });

  // R85 lead: an unconfirmed owner is stopped at the small allowance, so the
  // page must not say "of 400" while the app refuses at 20.
  it("shows an unconfirmed owner's small allowance and why", async () => {
    const page = await workspacePage({
      peopleUsage: [
        {
          email: "new@example.com",
          aiCalls: 20,
          uploadBytes: 512 * 1024 * 1024,
          aiLimit: 20,
          uploadLimitBytes: 1024 * 1024 * 1024,
          smallAllowance: true,
        },
      ],
    });
    expect(page).toContain("AI calls today: 20 of 20 for calls made here");
    expect(page).toContain("Uploads today: 512 MB of 1.0 GB for uploads made here");
    expect(page).toContain("Email not confirmed: the small daily allowance applies until they confirm it.");
  });

  it("says when the counters could not be read", async () => {
    expect(await workspacePage({ peopleUsage: null })).toContain("Couldn't read today's counters. Reload to try again.");
  });
});

describe("the workspace page's admin actions", () => {
  it("lists a disconnect with its platform", async () => {
    const page = await workspacePage({
      actions: [
        {
          id: "act-1",
          createdAt: new Date("2026-12-04T10:00:00Z"),
          operatorEmail: "ops@example.com",
          action: "disconnect",
          detail: { old: { platform: "instagram" }, new: { platform: "instagram" } },
        },
      ],
    });
    expect(page).toContain("Disconnected Instagram at the account holder's request");
    expect(page).toContain("2026-12-04 10:00 UTC by ops@example.com");
  });
});

// R85-S fix round 1: the operator sees which account a disconnect would remove, and the members.
describe("the workspace page's disconnect panel", () => {
  it("names each connected account as Settings does, with when it was connected", async () => {
    const page = await workspacePage({
      connections: [
        { id: "conn-1", platform: "instagram", name: "surfco", connectedAt: new Date("2026-11-05T09:00:00Z") },
        { id: "conn-2", platform: "x", name: null, connectedAt: new Date("2026-11-06T10:30:00Z") },
      ],
    });
    expect(page).toContain("Instagram: surfco, connected 2026-11-05 09:00 UTC");
    expect(page).toContain("X: no account name stored, connected 2026-11-06 10:30 UTC");
    expect(page).toContain("Whether an account came through a client's connect link is not recorded.");
  });
});

// R106-L fix round 3: the ids of the workspace's client upload links, so a
// large `ul/<id>/` folder in the Blob browser can be matched to it.
describe("the workspace page's client upload links", () => {
  it("names each link's id, its folder, when it was made and whether it was revoked, and never a token", async () => {
    const page = await workspacePage({
      uploadLinks: [
        { id: "clink123abc", createdAt: new Date("2026-11-02T10:00:00Z"), revokedAt: null },
        { id: "clinkold789", createdAt: new Date("2026-10-01T10:00:00Z"), revokedAt: new Date("2026-11-01T09:30:00Z") },
      ],
    });
    expect(page).toContain("Client upload links");
    expect(page).toContain("clink123abc");
    expect(page).toContain("ul/clink123abc/");
    expect(page).toContain("made 2026-11-02 10:00 UTC, in use");
    expect(page).toContain("made 2026-10-01 10:00 UTC, revoked 2026-11-01 09:30 UTC");
    expect(page).not.toMatch(/token/i);
  });

  it("says when the workspace has none", async () => {
    expect(await workspacePage()).toContain("No client upload link.");
  });
});

describe("the workspace page's members", () => {
  it("lists every member's email and role", async () => {
    const page = await workspacePage({
      members: [
        { email: "owner@example.com", role: "owner" },
        { email: "staff@example.com", role: "member" },
      ],
    });
    expect(page).toContain("owner@example.com Owner");
    expect(page).toContain("staff@example.com Member");
  });
});
