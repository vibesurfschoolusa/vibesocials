import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { abortSignalTimeoutOnFakeClock, headersNeverCome } from "@/lib/stallingFetch.testkit";

const m = vi.hoisted(() => ({
  connectionFindUnique: vi.fn(),
  checkRateLimit: vi.fn(),
  refreshConnection: vi.fn(),
  list: vi.fn(),
  flagRejectedToken: vi.fn(),
  fetch: vi.fn(),
}));

// Only a read of the connection exists here: any write to the database throws.
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findUnique: m.connectionFindUnique } } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/server/platforms/connectionRefresh", () => ({ refreshConnectionToken: m.refreshConnection }));
vi.mock("@/app/api/connections/google_business_profile/gbpLocations", () => ({ listGbpLocationsWithToken: m.list }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: m.flagRejectedToken,
}));

import { WATCHED_REVIEWS_BUDGET_MS, countIn, readNewReviewCount } from "./newReviewCounts";

const NOW = new Date("2026-12-28T15:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const loc = (n: number) => `accounts/1/locations/${n}`;
const LOCATION = loc(1);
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

const listing = (count: number) => ({
  ok: true,
  locations: Array.from({ length: count }, (_, i) => ({ resourceName: loc(i + 1), title: `Shop ${i + 1}`, storeCode: null })),
  complete: true,
});
/** Each location's answer, by its number. */
const answers = (reply: (location: number) => Response) =>
  m.fetch.mockImplementation(async (url: string) => reply(Number(/locations\/(\d+)\//.exec(url)?.[1])));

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
  m.list.mockResolvedValue(listing(1));
  m.flagRejectedToken.mockResolvedValue("flagged");
  m.fetch.mockImplementation(async () => answer([]));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const owner = () => readNewReviewCount("ws-1", "owner", MONTH);
const member = () => readNewReviewCount("ws-1", "member", MONTH);

describe("countIn", () => {
  const read = (reviews: unknown[], hasMore: boolean, window = MONTH) => countIn(reviews as never, hasMore, window);

  it("counts by when a review was written, start included and end not", () => {
    // The first is an old review edited yesterday: not new.
    const reviews = [review(ago(100), ago(1)), review(ago(7)), review(ago(10)), review(ago(14)), review(ago(29))];
    expect(read(reviews, false, { start: ago(7), end: NOW })).toEqual({ count: 1, atLeast: false });
    expect(read(reviews, false, { start: ago(14), end: ago(7) })).toEqual({ count: 2, atLeast: false });
    expect(read(reviews, false)).toEqual({ count: 4, atLeast: false });
  });

  it.each([
    ["40 and another page, all inside: at least 40", many(40), true, { count: 40, atLeast: true }],
    ["50 and no other page: exactly 50", many(50), false, { count: 50, atLeast: false }],
    ["50 and another page, the oldest updated before the start: exact", [...many(49), review(ago(31))], true, { count: 49, atLeast: false }],
    ["none and no other page: 0", [], false, { count: 0, atLeast: false }],
  ])("%s", (_label, reviews, hasMore, count) => {
    expect(read(reviews, hasMore)).toEqual(count);
  });
});

describe("readNewReviewCount", () => {
  it.each([
    ["no Google connection", null],
    ["a member, with no location chosen", conn({ metadata: {} })],
  ])("%s: none, and Google isn't asked", async (_label, connection) => {
    m.connectionFindUnique.mockResolvedValue(connection);
    expect(await member()).toEqual({ state: "none" });
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.list).not.toHaveBeenCalled();
  });

  it("an owner's is the sum over every watched location", async () => {
    m.list.mockResolvedValue(listing(3));
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: loc(1), watchedLocations: [loc(1), loc(2)] } }));
    answers((n) => answer(many(n)));
    expect(await owner()).toEqual({ state: "read", count: 3, atLeast: false });
    expect(m.fetch).toHaveBeenCalledTimes(2);
  });

  it("a member's is the saved location's, without a listing", async () => {
    m.list.mockResolvedValue(listing(3));
    answers((n) => answer(many(n)));
    expect(await member()).toEqual({ state: "read", count: 1, atLeast: false });
    expect(m.list).not.toHaveBeenCalled();
    const url = new URL(m.fetch.mock.calls[0][0]);
    expect(url.pathname).toBe(`/v4/${LOCATION}/reviews`);
    expect(url.searchParams.get("orderBy")).toBe("updateTime desc");
  });

  it("a location that couldn't be read makes the count 'or more', and a zero too", async () => {
    m.list.mockResolvedValue(listing(2));
    answers((n) => (n === 1 ? answer(many(4)) : new Response("{}", { status: 503 })));
    expect(await owner()).toEqual({ state: "read", count: 4, atLeast: true });
    answers((n) => (n === 1 ? answer([]) : new Response("{}", { status: 503 })));
    expect(await owner()).toEqual({ state: "read", count: 0, atLeast: true });
  });

  it("more locations than one read takes: 'or more'", async () => {
    m.list.mockResolvedValue(listing(12));
    answers(() => answer(many(1)));
    expect(await owner()).toEqual({ state: "read", count: 10, atLeast: true });
  });

  it("a connection already flagged is a problem, and Google isn't asked", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ needsReconnect: true }));
    expect(await owner()).toEqual({ state: "problem", problem: "connection" });
    expect(m.list).not.toHaveBeenCalled();
  });

  it("holds 60 reads in 10 minutes for the whole workspace", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect(await owner()).toEqual({ state: "problem", problem: "try-later" });
    expect(m.checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "workspace:ws-1", limit: 60, windowMs: 600_000 }),
    );
    expect(m.list).not.toHaveBeenCalled();
  });

  it("refreshes a token about to run out before asking", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt: new Date(NOW.getTime() + 60_000) }));
    m.refreshConnection.mockResolvedValue(conn({ accessToken: "fresh" }));
    expect(await owner()).toMatchObject({ state: "read" });
    expect(m.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer fresh");
  });

  it("flags a token Google refuses", async () => {
    answers(() => new Response("{}", { status: 401 }));
    expect(await owner()).toEqual({ state: "problem", problem: "connection" });
    expect(m.flagRejectedToken).toHaveBeenCalledTimes(1);
  });

  it("a Google outage is try later, never a zero", async () => {
    answers(() => new Response("{}", { status: 503 }));
    expect(await owner()).toEqual({ state: "problem", problem: "try-later" });
  });

  it("gives up within the budget", async () => {
    m.list.mockImplementation(() => new Promise(() => {}));
    const reading = owner();
    await vi.advanceTimersByTimeAsync(WATCHED_REVIEWS_BUDGET_MS);
    expect(await reading).toEqual({ state: "problem", problem: "try-later" });
    m.fetch.mockImplementation(headersNeverCome);
    const theirs = member();
    await vi.advanceTimersByTimeAsync(WATCHED_REVIEWS_BUDGET_MS);
    expect(await theirs).toEqual({ state: "problem", problem: "try-later" });
  }, 5_000);

  it("logs no review text, name or location", async () => {
    answers(() => answer([review(ago(1))]));
    await owner();
    answers(() => new Response("{}", { status: 500 }));
    await owner();
    const said = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    expect(said).not.toMatch(/Secret words|Pat Private|accounts\/1|locations\/1|Surf Co|Shop 1/);
  });
});
