import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { abortSignalTimeoutOnFakeClock, headersNeverCome } from "@/lib/stallingFetch.testkit";

const m = vi.hoisted(() => ({
  connectionFindUnique: vi.fn(),
  checkRateLimit: vi.fn(),
  refreshConnection: vi.fn(),
  resolveLocation: vi.fn(),
  flagRejectedToken: vi.fn(),
  fetch: vi.fn(),
}));

// Only a read of the connection exists here: any write to the database throws.
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findUnique: m.connectionFindUnique } } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/server/platforms/connectionRefresh", () => ({ refreshConnectionToken: m.refreshConnection }));
vi.mock("@/server/platforms/gbpLocation", () => ({ resolveGbpLocationName: m.resolveLocation }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: m.flagRejectedToken,
}));

import { NEW_REVIEWS_BUDGET_MS, readNewReviewCounts } from "./newReviewCounts";

const NOW = new Date("2026-12-28T15:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LOCATION = "accounts/1/locations/22";
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const MONTH = { start: ago(30), end: NOW };

function conn(over: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    workspaceId: "ws-1",
    platform: "google_business_profile",
    accessToken: "gbp-access",
    refreshToken: "gbp-refresh",
    expiresAt: new Date(NOW.getTime() + HOUR),
    needsReconnect: false,
    metadata: { locationName: LOCATION, locationTitle: "Surf Co" },
    ...over,
  };
}

let nextId = 0;
const review = (created: Date, updated: Date = created) => ({
  name: `${LOCATION}/reviews/r${++nextId}`,
  reviewer: { displayName: "Pat Private" },
  starRating: "FIVE",
  comment: "Secret words",
  createTime: created.toISOString(),
  updateTime: updated.toISOString(),
});
const answer = (reviews: unknown[], nextPageToken?: string) => new Response(JSON.stringify({ reviews, nextPageToken }), { status: 200 });
const many = (count: number, created = ago(2)) => Array.from({ length: count }, () => review(created));

let logs: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  vi.useFakeTimers({ now: NOW });
  abortSignalTimeoutOnFakeClock();
  vi.stubGlobal("fetch", m.fetch);
  logs = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  m.connectionFindUnique.mockResolvedValue(conn());
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.resolveLocation.mockImplementation(async (_token: string, name: string) => name);
  m.flagRejectedToken.mockResolvedValue("flagged");
  m.fetch.mockImplementation(async () => answer([]));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readNewReviewCounts", () => {
  it.each([
    ["no Google connection", null],
    ["no location chosen", conn({ metadata: {} })],
  ])("%s: none, and Google isn't asked", async (_label, connection) => {
    m.connectionFindUnique.mockResolvedValue(connection);
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "none" });
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("counts by when a review was written, start included and end not, for each window", async () => {
    m.fetch.mockResolvedValue(
      answer([
        review(ago(100), ago(1)), // an old review edited yesterday is not new
        review(ago(7)),
        review(ago(10)),
        review(ago(14)),
        review(ago(29)),
      ]),
    );
    expect(await readNewReviewCounts("ws-1", [{ start: ago(7), end: NOW }, { start: ago(14), end: ago(7) }, MONTH])).toEqual({
      state: "read",
      title: "Surf Co",
      counts: [
        { count: 1, atLeast: false },
        { count: 2, atLeast: false },
        { count: 4, atLeast: false },
      ],
    });
    expect(m.fetch).toHaveBeenCalledTimes(1);
    const url = new URL(m.fetch.mock.calls[0][0]);
    expect(url.pathname).toBe(`/v4/${LOCATION}/reviews`);
    expect(url.searchParams.get("pageSize")).toBe("50");
    expect(url.searchParams.get("orderBy")).toBe("updateTime desc");
  });

  it.each([
    ["40 and another page, all inside: at least 40", () => answer(many(40), "next"), { count: 40, atLeast: true }],
    ["50 and no other page: exactly 50", () => answer(many(50)), { count: 50, atLeast: false }],
    [
      "50 and another page, the oldest updated before the start: exact",
      () => answer([...many(49), review(ago(31))], "next"),
      { count: 49, atLeast: false },
    ],
    ["none and no other page: 0", () => answer([]), { count: 0, atLeast: false }],
  ])("%s", async (_label, reply, count) => {
    m.fetch.mockResolvedValueOnce(reply());
    expect(await readNewReviewCounts("ws-1", [MONTH])).toMatchObject({ state: "read", counts: [count] });
  });

  it("judges each window on its own", async () => {
    m.fetch.mockResolvedValueOnce(answer([...many(3), ...many(4, ago(10))], "next"));
    const weeks = [{ start: ago(7), end: NOW }, { start: ago(14), end: ago(7) }];
    expect(await readNewReviewCounts("ws-1", weeks)).toMatchObject({
      counts: [
        { count: 3, atLeast: false },
        { count: 4, atLeast: true },
      ],
    });
  });

  it("a connection already flagged is a problem, and Google isn't asked", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ needsReconnect: true }));
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "problem", problem: "connection" });
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("holds 60 reads in 10 minutes for the whole workspace", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "problem", problem: "try-later" });
    expect(m.checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "workspace:ws-1", limit: 60, windowMs: 600_000 }),
    );
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("refreshes a token about to run out before asking", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt: new Date(NOW.getTime() + 60_000) }));
    m.refreshConnection.mockResolvedValue(conn({ accessToken: "fresh" }));
    expect(await readNewReviewCounts("ws-1", [MONTH])).toMatchObject({ state: "read" });
    expect(m.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer fresh");
  });

  it("flags a token Google refuses", async () => {
    m.fetch.mockImplementation(async () => new Response("{}", { status: 401 }));
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "problem", problem: "connection" });
    expect(m.flagRejectedToken).toHaveBeenCalledTimes(1);
  });

  it("a Google outage is try later, never a zero", async () => {
    m.fetch.mockImplementation(async () => new Response("{}", { status: 503 }));
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "problem", problem: "try-later" });
  });

  it("gives up after 10 seconds", async () => {
    expect(NEW_REVIEWS_BUDGET_MS).toBe(10_000);
    m.fetch.mockImplementation(headersNeverCome);
    const reading = readNewReviewCounts("ws-1", [MONTH]);
    await vi.advanceTimersByTimeAsync(NEW_REVIEWS_BUDGET_MS);
    expect(await reading).toEqual({ state: "problem", problem: "try-later" });
  }, 5_000);

  it("a store code is looked up inside the same time", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: "STORE-7" } }));
    m.resolveLocation.mockResolvedValue(LOCATION);
    expect(await readNewReviewCounts("ws-1", [MONTH])).toEqual({ state: "read", title: null, counts: [{ count: 0, atLeast: false }] });
    expect(m.resolveLocation.mock.calls[0].slice(0, 3)).toEqual(["gbp-access", "STORE-7", NOW.getTime() + 10_000]);
  });

  it("logs no review text, name or location", async () => {
    m.fetch.mockResolvedValueOnce(answer([review(ago(1))]));
    await readNewReviewCounts("ws-1", [MONTH]);
    m.fetch.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    await readNewReviewCounts("ws-1", [MONTH]);
    const said = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    expect(said).not.toMatch(/Secret words|Pat Private|accounts\/1|locations\/22|Surf Co/);
  });
});
