import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findActiveReviewLinkMock, viewPropsMock, buildMonthlyReportMock, findLogoMock, workspaceFindUniqueMock } =
  vi.hoisted(() => ({
    workspaceFindUniqueMock: vi.fn(),
    findLogoMock: vi.fn(),
    findActiveReviewLinkMock: vi.fn(),
    viewPropsMock: vi.fn(),
    buildMonthlyReportMock: vi.fn(),
  }));

vi.mock("@/lib/db", () => ({ prisma: { workspace: { findUnique: workspaceFindUniqueMock } } }));
vi.mock("@/lib/clientPageLogo", () => ({ findClientPageLogo: findLogoMock }));
vi.mock("@/server/reviewLink", () => ({ findActiveReviewLink: findActiveReviewLinkMock }));
// The page must never build the report itself: it reaches the client only
// through the limited route.
vi.mock("@/server/reports/monthlyReport", () => ({ buildMonthlyReport: buildMonthlyReportMock }));
// The report is fetched by a client component; what the page hands it is what matters here.
vi.mock("./client-report-view", () => ({
  ClientReportView: (props: Record<string, unknown>) => {
    viewPropsMock(props);
    return createElement("section", null, "report");
  },
}));

import { REPORT_MONTH_INVALID_MESSAGE } from "@/lib/monthlyReport";
import { REVIEW_LINK_INACTIVE_MESSAGE } from "@/lib/reviewLink";

import ClientReportPage, { metadata } from "./page";
import { CLIENT_LINK_PREVIEW } from "@/lib/linkPreview";

const TOKEN = "T".repeat(43);
const LINK = { id: "link-1", workspaceId: "ws-1", workspaceName: "Surf & Co" };

async function render(token = TOKEN, searchParams: Record<string, string | string[]> = {}): Promise<string> {
  return renderToStaticMarkup(
    (await ClientReportPage({
      params: Promise.resolve({ token }),
      searchParams: Promise.resolve(searchParams),
    })) as ReactElement,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
  findActiveReviewLinkMock.mockReset();
  viewPropsMock.mockReset();
  findActiveReviewLinkMock.mockResolvedValue(LINK);
  findLogoMock.mockReset();
  findLogoMock.mockResolvedValue(null);
  workspaceFindUniqueMock.mockReset();
  workspaceFindUniqueMock.mockResolvedValue({ createdAt: new Date("2026-01-15T00:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the client's report page", () => {
  it("is not indexed and passes no referrer", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
  });

  it("shows an unknown and a revoked link identically, with only the sentence", async () => {
    findActiveReviewLinkMock.mockResolvedValue(null);
    const unknown = await render("unknown");
    const revoked = await render(TOKEN);

    expect(unknown).toBe(revoked);
    expect(unknown).toContain(REVIEW_LINK_INACTIVE_MESSAGE);
    // R11-pages L5: the h1 says what happened.
    expect(unknown).toMatch(/<h1[^>]*>This link is not active<\/h1>/);
    expect(unknown).not.toContain("<section");
    expect(unknown).not.toContain('name="month"');
    expect(viewPropsMock).not.toHaveBeenCalled();
  });

  // R73-T item 13: the same Terms and Privacy links as /v and /u.
  it("gives a link that is not active the Terms and Privacy links", async () => {
    findActiveReviewLinkMock.mockResolvedValue(null);
    const html = await render();
    expect(html).toMatch(/<a [^>]*href="\/terms"[^>]*>Terms<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/privacy"[^>]*>Privacy Policy<\/a>/);
  });

  it("hands the report view only the token and the month, and shows the month list", async () => {
    const html = await render(TOKEN, { month: "2026-09", workspaceId: "ws-2" });

    expect(findActiveReviewLinkMock).toHaveBeenCalledWith(TOKEN);
    expect(viewPropsMock).toHaveBeenCalledWith({ token: TOKEN, month: "2026-09" });
    expect(html).toContain('name="month"');
    // R60 pages-a-2 L2: the view draws Print once the report has loaded, never the page.
    expect(html).not.toContain("Print or save as PDF");
    expect(html).toContain("Sent with Vibe Socials");
    expect(html).toContain(`href="/v/${TOKEN}"`);
    expect(html).not.toContain("ws-1");
    expect(html).not.toContain("link-1");
    expect(buildMonthlyReportMock).not.toHaveBeenCalled();
  });

  it("defaults to the last full month", async () => {
    await render();
    expect(viewPropsMock).toHaveBeenCalledWith({ token: TOKEN, month: "2026-10" });
  });

  it("defaults to the month in progress for a workspace made this month (R5-new-customer L9)", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ createdAt: new Date("2026-11-02T00:00:00Z") });
    await render();
    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: { createdAt: true } });
    expect(viewPropsMock).toHaveBeenCalledWith({ token: TOKEN, month: "2026-11" });
  });

  it("refuses a month outside the list without asking for a report", async () => {
    const html = await render(TOKEN, { month: "2030-01" });
    expect(html).toContain(REPORT_MONTH_INVALID_MESSAGE);
    // R12-pages L6: the page still has an h1 without a report.
    expect(html).toMatch(/<h1[^>]*>Monthly report<\/h1>/);
    expect(viewPropsMock).not.toHaveBeenCalled();
  });
});

describe("the client's report page's link preview", () => {
  it("tells the client what the link is for", () => {
    expect(metadata.description).toBe(CLIENT_LINK_PREVIEW.report);
  });
});
