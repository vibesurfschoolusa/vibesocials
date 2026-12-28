import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getCurrentUser: vi.fn(async () => ({ id: "u1" })) }));
vi.mock("@/components/dashboard/dashboard-home", () => ({ DashboardHome: () => null }));
vi.mock("@/components/landing", () => ({ Landing: () => null }));
vi.mock("@/components/server-signed-out-sync", () => ({ ServerSignedOutSync: () => null }));
vi.mock("@/lib/trialOffer", () => ({ startingPrice: vi.fn(async () => null) }));

const m = vi.hoisted(() => ({
  context: null as null | { role: "owner" | "member"; workspace: Record<string, unknown> },
  contextError: null as Error | null,
  findUnique: vi.fn(),
}));
vi.mock("@/lib/workspace", () => ({
  getWorkspaceContext: vi.fn(async () => {
    if (m.contextError) throw m.contextError;
    return m.context;
  }),
}));
vi.mock("@/lib/db", () => ({ prisma: { workspace: { findUnique: m.findUnique } } }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { getCurrentUser } from "@/lib/auth";

import { Landing } from "@/components/landing";
import { ServerSignedOutSync } from "@/components/server-signed-out-sync";

import HomePage from "./page";

const WORKSPACE = {
  id: "ws1",
  companyWebsite: "https://example.com",
  defaultHashtags: null,
  businessFacts: null as string | null,
  brandVoice: null,
  brandVoiceExamples: null,
};

afterEach(() => {
  vi.unstubAllEnvs();
  m.context = null;
  m.contextError = null;
  m.findUnique.mockReset();
});

type Setup = { role: string; footerSet: boolean; websiteSet: boolean; businessFactsSet: boolean; hasClientLink: boolean } | null;
const setupOf = async () => ((await HomePage()) as { props: { setup: Setup } }).props.setup;

// S2: the Get started steps read the footer and business facts of the active
// workspace here, on the server, as booleans.
describe("HomePage — the workspace setup the dashboard gets", () => {
  it("an owner: which settings are set, and whether a client link is on", async () => {
    m.context = { role: "owner", workspace: WORKSPACE };
    m.findUnique.mockResolvedValue({ _count: { uploadLinks: 0, reviewLinks: 1, connectLinks: 0 } });
    expect(await setupOf()).toEqual({ role: "owner", footerSet: true, websiteSet: true, businessFactsSet: false, hasClientLink: true });
    expect(m.findUnique).toHaveBeenCalledWith({
      where: { id: "ws1" },
      select: {
        _count: {
          select: {
            uploadLinks: { where: { revokedAt: null } },
            reviewLinks: { where: { revokedAt: null } },
            connectLinks: { where: { revokedAt: null, expiresAt: { gt: expect.any(Date) } } },
          },
        },
      },
    });
  });

  // Fix round 1: only active links count, the rule each link's own page uses
  // (a connect link also expires; upload and review links do not).
  it("an expired connect link that was never revoked does not count", async () => {
    const now = new Date("2026-11-12T10:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      m.context = { role: "owner", workspace: WORKSPACE };
      const links = [{ revokedAt: null, expiresAt: new Date(now.getTime() - 60_000) }];
      type Filter = { where: { revokedAt: null; expiresAt?: { gt: Date } } };
      m.findUnique.mockImplementation(async (args: { select: { _count: { select: Record<string, Filter> } } }) => {
        const where = args.select._count.select.connectLinks.where;
        const active = links.filter(
          (link) => link.revokedAt === null && (!where.expiresAt || link.expiresAt > where.expiresAt.gt),
        );
        return { _count: { uploadLinks: 0, reviewLinks: 0, connectLinks: active.length } };
      });
      expect((await setupOf())?.hasClientLink).toBe(false);

      links[0].expiresAt = new Date(now.getTime() + 60_000);
      expect((await setupOf())?.hasClientLink).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an owner with no link on", async () => {
    m.context = { role: "owner", workspace: WORKSPACE };
    m.findUnique.mockResolvedValue({ _count: { uploadLinks: 0, reviewLinks: 0, connectLinks: 0 } });
    expect((await setupOf())?.hasClientLink).toBe(false);
  });

  it("a workspace that says what it does has that step done", async () => {
    m.context = { role: "member", workspace: { ...WORKSPACE, businessFacts: "We fix leaks." } };
    expect((await setupOf())?.businessFactsSet).toBe(true);
  });

  it("a member: no link query", async () => {
    m.context = { role: "member", workspace: WORKSPACE };
    expect(await setupOf()).toEqual({ role: "member", footerSet: true, websiteSet: true, businessFactsSet: false, hasClientLink: false });
    expect(m.findUnique).not.toHaveBeenCalled();
  });

  it("a failed read leaves the setup unknown, so the block stays hidden", async () => {
    m.contextError = new Error("db down");
    expect(await setupOf()).toBeNull();
    m.contextError = null;
    m.context = { role: "owner", workspace: WORKSPACE };
    m.findUnique.mockRejectedValue(new Error("db down"));
    expect(await setupOf()).toBeNull();
  });
});

// R32 publishing L1: the dashboard's reads name the workspace the page was drawn for.
describe("HomePage — the workspace the dashboard reads", () => {
  const workspaceIdOf = async () => ((await HomePage()) as { props: { workspaceId: string | null } }).props.workspaceId;

  it("passes the active workspace's id, also when the setup read fails", async () => {
    m.context = { role: "owner", workspace: WORKSPACE };
    m.findUnique.mockResolvedValue(null);
    expect(await workspaceIdOf()).toBe("ws1");
    m.findUnique.mockRejectedValue(new Error("db down"));
    expect(await workspaceIdOf()).toBe("ws1");
  });

  it("passes null when the workspace can't be read", async () => {
    m.contextError = new Error("db down");
    expect(await workspaceIdOf()).toBeNull();
  });
});

// Go-live check 2026-11-11: the dashboard gets the platforms this site offers,
// so its YouTube card names Pinterest only where Pinterest is configured.
describe("HomePage — signed in", () => {
  it("passes the site's platforms without Pinterest when it is not configured", async () => {
    vi.stubEnv("PINTEREST_APP_ID", "");
    const element = (await HomePage()) as { props: { availablePlatforms: string[] } };
    expect(element.props.availablePlatforms).not.toContain("pinterest");
    expect(element.props.availablePlatforms).toContain("instagram");
  });

  it("includes Pinterest when its app is configured", async () => {
    vi.stubEnv("PINTEREST_APP_ID", "app");
    vi.stubEnv("PINTEREST_APP_SECRET", "test-secret");
    vi.stubEnv("PINTEREST_REDIRECT_URI", "https://example.test/callback");
    const element = (await HomePage()) as { props: { availablePlatforms: string[] } };
    expect(element.props.availablePlatforms).toContain("pinterest");
  });

  // R74: in Pinterest test mode no Pin numbers are read, so the numbers list
  // the YouTube card names leaves Pinterest out, while Pinterest stays offered.
  it("leaves Pinterest out of the numbers list in test mode, and keeps it in live mode", async () => {
    vi.stubEnv("PINTEREST_APP_ID", "app");
    vi.stubEnv("PINTEREST_APP_SECRET", "test-secret");
    vi.stubEnv("PINTEREST_REDIRECT_URI", "https://example.test/callback");
    vi.stubEnv("PINTEREST_API_ENV", "sandbox");
    const testMode = (await HomePage()) as { props: { availablePlatforms: string[]; metricPlatforms: string[] } };
    expect(testMode.props.availablePlatforms).toContain("pinterest");
    expect(testMode.props.metricPlatforms).not.toContain("pinterest");
    expect(testMode.props.metricPlatforms).toContain("instagram");
    vi.stubEnv("PINTEREST_API_ENV", "");
    const live = (await HomePage()) as { props: { metricPlatforms: string[] } };
    expect(live.props.metricPlatforms).toContain("pinterest");
  });
});

// R2-client-journey L2: /go sends a person who is not a member of the link's
// workspace here with ?notice=other-workspace; the page names the signed-in
// account (from the session, never from the address) and no workspace.
describe("HomePage — the other-workspace notice from /go", () => {
  const noticeOf = async (query: Record<string, string>) =>
    ((await HomePage({ searchParams: Promise.resolve(query) })) as { props: { notice?: string | null } }).props.notice;

  // R88-N item 1: the same sentence for a removed member and for another
  // account's link (/go cannot tell them apart without naming the workspace),
  // so it gives both next steps.
  it("names the signed-in account and says what to do, removed or another account's", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce({ id: "u1", email: "owner@example.com" } as never);
    expect(await noticeOf({ notice: "other-workspace" })).toBe(
      "That link is for a workspace you're not a member of. If you were removed, ask its owner to invite you again; if it's another account's, sign in with that account. You are signed in as owner@example.com.",
    );
  });

  it("no notice without the parameter or with an unknown one", async () => {
    vi.mocked(getCurrentUser).mockResolvedValue({ id: "u1", email: "owner@example.com" } as never);
    expect(await noticeOf({})).toBeNull();
    expect(await noticeOf({ notice: "something-else" })).toBeNull();
  });
});

// R19 new-customer L1: the server rendered the Landing (nobody signed in), so a
// tab whose cached session still names someone reads it again and follows.
describe("HomePage — signed out", () => {
  it("renders the Landing with the client sync beside it", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    const page = (await HomePage()) as { props: { children: Array<{ type: unknown }> } };
    expect(page.props.children.map((child) => child.type)).toEqual([Landing, ServerSignedOutSync]);
  });
});

// R73-T item 5: the description names the platforms this site offers, Pinterest too once it is set up.
describe("HomePage metadata", () => {
  it("names Pinterest when it can be connected", async () => {
    vi.stubEnv("PINTEREST_APP_ID", "1234567");
    vi.stubEnv("PINTEREST_APP_SECRET", "pin-secret");
    vi.stubEnv("PINTEREST_REDIRECT_URI", "https://app.example/api/auth/pinterest/callback");
    const { generateMetadata } = await import("./page");
    expect((await generateMetadata()).description).toBe(
      "Vibe Socials lets small businesses and creators publish one photo or video to TikTok, YouTube, Instagram, X, LinkedIn, Facebook Page, Google Business Profile and Pinterest at once.",
    );
  });

  it("leaves Pinterest out when it is not set up", async () => {
    vi.stubEnv("PINTEREST_APP_ID", undefined);
    const { generateMetadata } = await import("./page");
    expect((await generateMetadata()).description).toBe(
      "Vibe Socials lets small businesses and creators publish one photo or video to TikTok, YouTube, Instagram, X, LinkedIn, Facebook Page and Google Business Profile at once.",
    );
  });

  it("keeps the title", async () => {
    const { generateMetadata } = await import("./page");
    expect((await generateMetadata()).title).toBe("Vibe Socials | Upload once, post everywhere");
  });
});
