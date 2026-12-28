import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getWorkspaceContextMock, buildMonthlyReportMock, linkFindFirstMock, workspaceFindUniqueMock, redirectMock } =
  vi.hoisted(() => ({
    getWorkspaceContextMock: vi.fn(),
    workspaceFindUniqueMock: vi.fn(),
    buildMonthlyReportMock: vi.fn(),
    linkFindFirstMock: vi.fn(),
    redirectMock: vi.fn((url: string) => {
      throw new Error(`REDIRECT ${url}`);
    }),
  }));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/server/reports/monthlyReport", () => ({ buildMonthlyReport: buildMonthlyReportMock }));
vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceReviewLink: { findFirst: linkFindFirstMock },
    workspace: { findUnique: workspaceFindUniqueMock },
  },
}));
vi.mock("next/navigation", () => ({ redirect: redirectMock }));

import { REPORT_MONTH_INVALID_MESSAGE } from "@/lib/monthlyReport";

import ReportsPage from "./page";

function context(role: "owner" | "member" = "member") {
  return { user: { id: "user-1" }, workspace: { id: "ws-1", name: "Surf Co" }, role };
}

const REPORT = {
  month: "2026-10",
  workspaceName: "Surf Co",
  logoUrl: "https://abc.public.blob.vercel-storage.com/logos/ws-1/0123456789abcdef.png",
  inProgress: false,
  postCount: 0,
  posts: [],
  totals: { resultsByPlatform: [], numbers: [] },
  listing: null,
  listingProblem: null,
  failed: [{ platform: "Instagram", count: 1 }],
};

async function render(searchParams: Record<string, string | string[]> = {}): Promise<string> {
  return renderToStaticMarkup(
    (await ReportsPage({ searchParams: Promise.resolve(searchParams) })) as ReactElement,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
  getWorkspaceContextMock.mockReset();
  buildMonthlyReportMock.mockReset();
  linkFindFirstMock.mockReset();
  redirectMock.mockClear();
  getWorkspaceContextMock.mockResolvedValue(context());
  buildMonthlyReportMock.mockResolvedValue(REPORT);
  linkFindFirstMock.mockResolvedValue(null);
  workspaceFindUniqueMock.mockReset();
  workspaceFindUniqueMock.mockResolvedValue({ createdAt: new Date("2026-01-15T00:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the Reports page", () => {
  it("sends a signed-out visitor to sign in and builds nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    await expect(render()).rejects.toThrow("REDIRECT /login?callbackUrl=%2Freports");
    expect(buildMonthlyReportMock).not.toHaveBeenCalled();
  });

  it("shows any member the active workspace's last full month by default", async () => {
    const html = await render();
    expect(buildMonthlyReportMock).toHaveBeenCalledWith("ws-1", "2026-10", expect.any(Date));
    expect(html).toContain("Surf Co: October 2026");
    expect(html).toContain('src="https://abc.public.blob.vercel-storage.com/logos/ws-1/0123456789abcdef.png"');
    expect(html).toContain("Print or save as PDF");
    expect(html).toContain('name="month"');
    // The workspace's own page links failures to Activity.
    expect(html).toContain('href="/activity"');
  });

  it("opens with one Reports heading that is hidden in print, and the report title is not an h1", async () => {
    const html = await render();
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Reports<\/h1>/);
    expect(html).toMatch(/<h2[^>]*>Surf Co: October 2026<\/h2>/);
    expect(html).toMatch(/<div[^>]*data-report-noprint[^>]*class="[^"]*print:hidden/);
    expect(html.indexOf(">Reports</h1>")).toBeLessThan(html.indexOf('name="month"'));
  });

  it("opens on the month in progress for a workspace made this month (R5-new-customer L9)", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ createdAt: new Date("2026-11-03T09:00:00Z") });
    await render();
    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: { createdAt: true } });
    expect(buildMonthlyReportMock).toHaveBeenCalledWith("ws-1", "2026-11", expect.any(Date));
  });

  it("reads no workspace date when the address names the month", async () => {
    await render({ month: "2026-10" });
    expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
  });

  it("takes the month from the address and the workspace only from the signed-in context", async () => {
    await render({ month: "2026-11", workspaceId: "ws-2", workspace: "ws-2" });
    expect(buildMonthlyReportMock).toHaveBeenCalledWith("ws-1", "2026-11", expect.any(Date));
  });

  it("refuses a month outside the list in plain words", async () => {
    const html = await render({ month: "2024-01" });
    expect(html).toContain(REPORT_MONTH_INVALID_MESSAGE);
    expect(buildMonthlyReportMock).not.toHaveBeenCalled();
  });

  it("tells an owner the client can open it, pointing at the Queue without the token", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("owner"));
    linkFindFirstMock.mockResolvedValue({ id: "link-1" });
    const html = await render();
    // R73-T item 15: said plainly, with the Queue as the way to the link.
    expect(html.replace(/<[^>]+>/g, "")).toContain(
      "Your client sees this report too: open the client review link (Queue) and choose Reports at the top.",
    );
    expect(html).toMatch(/\(<a [^>]*href="\/queue"[^>]*>Queue<\/a>\)/);
    expect(html).not.toContain("link-1");
    expect(html).not.toContain("/v/");
    expect(linkFindFirstMock.mock.calls[0][0].where).toEqual({ workspaceId: "ws-1", revokedAt: null });
  });

  it("says nothing of the client's link to a member, or when there is no link", async () => {
    linkFindFirstMock.mockResolvedValue({ id: "link-1" });
    expect(await render()).not.toContain("Your client sees this report");
    expect(linkFindFirstMock).not.toHaveBeenCalled();

    getWorkspaceContextMock.mockResolvedValue(context("owner"));
    linkFindFirstMock.mockResolvedValue(null);
    expect(await render()).not.toContain("Your client sees this report");
  });
  // R18 client-journey L1: a paused workspace's link does not open (server/reviewLink.ts).
  it("says nothing of the client's link while the workspace is paused, and says it once resumed", async () => {
    linkFindFirstMock.mockResolvedValue({ id: "link-1" });
    const owner = (pausedAt: Date | null) => ({
      ...context("owner"),
      workspace: { id: "ws-1", name: "Surf Co", pausedAt, pausedReason: null },
    });
    getWorkspaceContextMock.mockResolvedValue(owner(new Date("2026-11-09T00:00:00Z")));
    expect(await render()).not.toContain("Your client sees this report");
    getWorkspaceContextMock.mockResolvedValue(owner(null));
    expect(await render()).toContain("Your client sees this report");
  });

  // P1: on Starter the review link is paused, so the client cannot open it.
  it("says nothing of the client's link on Starter, and says it on Growth", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const LATER = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    const owner = (plan: string) => ({
      ...context("owner"),
      workspace: { id: "ws-1", name: "Surf Co", plan, planStatus: "active", currentPeriodEnd: LATER },
    });
    linkFindFirstMock.mockResolvedValue({ id: "link-1" });
    try {
      getWorkspaceContextMock.mockResolvedValue(owner("starter"));
      expect(await render()).not.toContain("Your client sees this report");
      getWorkspaceContextMock.mockResolvedValue(owner("growth"));
      expect(await render()).toContain("Your client sees this report");
    } finally {
      vi.stubEnv("BILLING_ENABLED", undefined);
    }
  });
});
