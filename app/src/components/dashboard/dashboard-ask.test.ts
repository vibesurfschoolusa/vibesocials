import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ connections: null as unknown[] | null, loading: false }));
vi.mock("next-auth/react", async () => {
  const { createContext } = await import("react");
  const session = { status: "authenticated", data: { user: { name: "Jane Doe" } } };
  return { SessionContext: createContext(session), useSession: () => session };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/hooks/useConnections", () => ({
  useConnections: () => ({ connections: m.connections, loading: m.loading, error: null, reload: () => {} }),
}));
vi.mock("@/hooks/usePostJobs", () => ({ usePostJobs: () => ({ jobs: [], loading: false, error: null, reload: () => {} }) }));
vi.mock("@/components/dashboard/recent-activity", () => ({ RecentActivity: () => null }));
vi.mock("@/components/dashboard/connection-health", () => ({ ConnectionHealth: () => null }));
vi.mock("@/components/dashboard/getting-started", () => ({ GettingStarted: () => null, WorkingForClients: () => null }));
vi.mock("@/components/dashboard/youtube-metrics-summary", () => ({ YouTubeMetricsSummary: () => null }));
vi.mock("@/components/dashboard/publish-health-card", () => ({ PublishHealthCard: () => null }));
vi.mock("@/components/dashboard/listing-metrics-card", () => ({ ListingMetricsCard: () => null }));
vi.mock("@/components/dashboard/needs-you", () => ({ NeedsYou: () => null }));

import { DashboardHome } from "./dashboard-home";

const html = () =>
  renderToStaticMarkup(createElement(DashboardHome, { availablePlatforms: [], metricPlatforms: [], workspaceId: "ws-1", setup: null }));
const google = (over: Record<string, unknown> = {}) => ({ platform: "google_business_profile", connected: true, ...over });
const ASK = /<a[^>]*href="\/reviews\/ask"[^>]*>.*?Ask for a review<\/a>/;

beforeEach(() => {
  m.connections = [google()];
  m.loading = false;
});

// 2026-12-28: one tap from the phone's first screen, for a business with a listing to review.
describe("the dashboard's Ask for a review button", () => {
  it("is beside the main button once Google is connected and its location chosen", () => {
    expect(html()).toMatch(ASK);
    expect(html()).toContain('href="/posts/new"');
  });

  it.each([
    ["no location chosen", [google({ needsLocation: true })]],
    ["Google not connected", [google({ connected: false })]],
    ["only another platform", [{ platform: "facebook_page", connected: true }]],
    ["the connections couldn't be read", null],
  ])("%s: not there", (_label, connections) => {
    m.connections = connections;
    expect(html()).not.toMatch(ASK);
  });

  it("isn't there while the header loads", () => {
    m.loading = true;
    expect(html()).not.toMatch(ASK);
  });
});
