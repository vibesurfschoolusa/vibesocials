import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

const { getWorkspaceContextMock, readListingNumbersMock } = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  readListingNumbersMock: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/server/listingNumbers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/listingNumbers")>()),
  readListingNumbers: readListingNumbersMock,
}));

import type { ListingMetricRow } from "@/lib/listingMetrics";
import {
  MISSING_WORKSPACE_ID_CODE,
  WORKSPACE_CHANGED_CODE,
  WORKSPACE_CHANGED_SAVE_MESSAGE,
} from "@/lib/workspaceChanged";
import { GET, LISTING_METRICS_WINDOW_DAYS } from "./route";

/** R32: a read from a page drawn for `workspaceId` (the mock's own by default; null sends none). */
function req(workspaceId: string | null = "ws-1"): Request {
  const address = new URL("http://localhost/api/insights/listing-metrics");
  if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
  return new Request(address);
}

/** `count` consecutive days ending on `end`, oldest first, as Google's answer is read. */
function span(end: string, count: number, over: Partial<ListingMetricRow> = {}): ListingMetricRow[] {
  const last = Date.parse(`${end}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, i) => ({
    day: new Date(last - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10),
    searchViews: 1,
    mapsViews: 1,
    calls: 1,
    directionRequests: 1,
    websiteClicks: 1,
    ...over,
  }));
}
const NOT_COUNTED = { searchViews: 0, mapsViews: 0, calls: 0, directionRequests: 0, websiteClicks: 0 };

const serve = (days: ListingMetricRow[], title: string | null = "Surf Co") =>
  readListingNumbersMock.mockResolvedValue({ state: "read", title, days });

beforeEach(() => {
  getWorkspaceContextMock.mockReset();
  readListingNumbersMock.mockReset();
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ role: "member" }));
  readListingNumbersMock.mockResolvedValue({ state: "none" });
  vi.useFakeTimers({ now: new Date("2026-11-10T15:00:00.000Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

// R32 publishing L1: a page drawn for another workspace (another tab switched)
// gets the switch sentence, never this workspace's numbers.
describe("GET /api/insights/listing-metrics - the page's workspace", () => {
  it("409s another workspace's id and reads nothing", async () => {
    const res = await GET(req("ws-2"));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: WORKSPACE_CHANGED_SAVE_MESSAGE, code: WORKSPACE_CHANGED_CODE });
    expect(readListingNumbersMock).not.toHaveBeenCalled();
  });

  it("400s a page that sent no id and reads nothing", async () => {
    const res = await GET(req(null));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(MISSING_WORKSPACE_ID_CODE);
    expect(readListingNumbersMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/insights/listing-metrics", () => {
  it("401s without a workspace and reads nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(readListingNumbersMock).not.toHaveBeenCalled();
  });

  it("serves any member the active workspace's listing for the last 90 days, with both 28-day totals", async () => {
    serve(span("2026-11-07", 90, { calls: 2 }));

    const res = await GET(req());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(readListingNumbersMock).toHaveBeenCalledExactlyOnceWith("ws-1", { start: "2026-08-12", end: "2026-11-09" });
    expect(body).toEqual({
      listing: {
        title: "Surf Co",
        windowDays: LISTING_METRICS_WINDOW_DAYS,
        endDay: "2026-11-07",
        current: { views: 56, calls: 56, directionRequests: 28, websiteClicks: 28 },
        previous: { views: 56, calls: 56, directionRequests: 28, websiteClicks: 28 },
      },
    });
  });

  it("keeps both windows whole after the end moves back past days Google hasn't counted", async () => {
    // The newest twelve days have no value yet, so they were read as zero.
    serve([...span("2026-10-28", 78), ...span("2026-11-09", 12, NOT_COUNTED)]);

    const body = await (await GET(req())).json();

    expect(body.listing.endDay).toBe("2026-10-28");
    expect(body.listing.current.calls).toBe(28);
    expect(body.listing.previous.calls).toBe(28);
  });

  it("compares with nothing when Google has no days before the current window", async () => {
    serve(span("2026-11-07", 3));
    const body = await (await GET(req())).json();
    expect(body.listing.current.calls).toBe(3);
    expect(body.listing.previous).toBeNull();
  });

  it("uses the workspace name when the listing has no saved title", async () => {
    serve(span("2026-11-07", 1), null);
    expect((await (await GET(req())).json()).listing.title).toBe("Acme");
  });

  it("answers an empty listing, not an error, with no listing chosen", async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ listing: null });
  });

  it("says when Google has no day for the chosen listing", async () => {
    serve([]);
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ listing: null, problem: "no-numbers" });
  });

  it.each(["connection", "try-later"] as const)("says why a chosen listing's numbers didn't load: %s", async (problem) => {
    readListingNumbersMock.mockResolvedValue({ state: "problem", problem });
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ listing: null, problem });
  });
});
