import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { abortSignalTimeoutOnFakeClock, headersNeverCome } from "@/lib/stallingFetch.testkit";

// Google's HTTP answers and the database are stubbed; the shared reader of the
// watched locations runs for real.
const m = vi.hoisted(() => ({
  connectionFindUnique: vi.fn(),
  resultFindMany: vi.fn(),
  refreshConnection: vi.fn(),
  flagRejectedToken: vi.fn(),
  list: vi.fn(),
  readListingNumbers: vi.fn(),
  fetch: vi.fn(),
}));

// Only these reads exist here: any write to the database throws.
vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { findUnique: m.connectionFindUnique },
    postJobResult: { findMany: m.resultFindMany },
  },
}));
vi.mock("@/server/platforms/connectionRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionRefresh")>()),
  refreshConnectionToken: m.refreshConnection,
}));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: m.flagRejectedToken,
}));
vi.mock("@/app/api/connections/google_business_profile/gbpLocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/connections/google_business_profile/gbpLocations")>()),
  listGbpLocationsWithToken: m.list,
}));
vi.mock("@/server/listingNumbers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/listingNumbers")>()),
  readListingNumbers: m.readListingNumbers,
}));

import { WATCHED_REVIEWS_BUDGET_MS, callsOf, lastWeekOf, readLastWeek } from "./lastWeek";

const NOW = new Date("2026-12-28T13:30:00.000Z"); // a Monday
const HOUR = 3_600_000;
const loc = (n: number) => `accounts/1/locations/${n}`;

describe("lastWeekOf", () => {
  const iso = (window: { start: Date; end: Date }) => [window.start.toISOString(), window.end.toISOString()];

  it("is Monday to Monday just ended, in the zone, and the week before it", () => {
    const { week, before, firstDay, lastDay } = lastWeekOf(NOW, "America/New_York");
    expect([firstDay, lastDay]).toEqual(["2026-12-21", "2026-12-27"]);
    expect(iso(week)).toEqual(["2026-12-21T05:00:00.000Z", "2026-12-28T05:00:00.000Z"]);
    expect(iso(before)).toEqual(["2026-12-14T05:00:00.000Z", "2026-12-21T05:00:00.000Z"]);
  });

  it("is the same week on any day of the week after, a late Tuesday run included", () => {
    for (let day = 0; day < 7; day++) {
      const { firstDay, lastDay } = lastWeekOf(new Date(NOW.getTime() + day * 24 * HOUR), "UTC");
      expect([day, firstDay, lastDay]).toEqual([day, "2026-12-21", "2026-12-27"]);
    }
    expect(lastWeekOf(new Date(NOW.getTime() + 7 * 24 * HOUR), "UTC").firstDay).toBe("2026-12-28");
  });

  it("a zone ahead of UTC, where it is Tuesday already", () => {
    const { week, firstDay } = lastWeekOf(NOW, "Pacific/Auckland");
    expect(firstDay).toBe("2026-12-21");
    expect(iso(week)).toEqual(["2026-12-20T11:00:00.000Z", "2026-12-27T11:00:00.000Z"]);
  });

  it("goes by the zone's day, not UTC's: Sunday evening there is still the week before's week", () => {
    expect(lastWeekOf(new Date("2026-12-28T02:00:00Z"), "America/New_York").firstDay).toBe("2026-12-14");
  });

  it("the weeks of the clock changes have 167 and 169 hours", () => {
    const spring = lastWeekOf(new Date("2026-03-09T13:30:00Z"), "America/New_York").week;
    expect(iso(spring)).toEqual(["2026-03-02T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
    const autumn = lastWeekOf(new Date("2026-10-26T13:30:00Z"), "Europe/Madrid").week;
    expect(iso(autumn)).toEqual(["2026-10-18T22:00:00.000Z", "2026-10-25T23:00:00.000Z"]);
  });

  it("the first week of January", () => {
    const { firstDay, lastDay } = lastWeekOf(new Date("2027-01-04T13:30:00Z"), "UTC");
    expect([firstDay, lastDay]).toEqual(["2026-12-28", "2027-01-03"]);
  });
});

/** `calls` a day, the last one on `end`; each day has a view, except the last `empty`, which Google sent without a value. */
function days(calls: number[], end = "2026-12-23", empty = 0) {
  const last = Date.parse(`${end}T00:00:00Z`);
  return calls.map((count, index) => ({
    day: new Date(last - (calls.length - 1 - index) * 24 * HOUR).toISOString().slice(0, 10),
    searchViews: index < calls.length - empty ? 1 : 0,
    mapsViews: 0,
    calls: count,
    directionRequests: 0,
    websiteClicks: 0,
  }));
}

describe("callsOf", () => {
  /** In the email about the week to Sunday 27 December. */
  const calls = (title: string | null, rows: ReturnType<typeof days>) => callsOf(title, rows, "2026-12-27");

  it("the last seven days Google counted, and the seven before them", () => {
    expect(calls("Surf Co", days([99, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 0]))).toEqual({
      state: "read",
      title: "Surf Co",
      firstDay: "2026-12-17",
      lastDay: "2026-12-23",
      count: 9,
      before: 7,
    });
  });

  it("13 counted days: no comparison; 7: still a count; 6: nothing to say", () => {
    expect(calls(null, days(Array(13).fill(1)))).toMatchObject({ count: 7, before: null });
    expect(calls(null, days(Array(7).fill(1)))).toMatchObject({ count: 7, before: null });
    expect(calls(null, days(Array(6).fill(1)))).toEqual({ state: "none" });
    expect(calls(null, [])).toEqual({ state: "none" });
  });

  /** Two calls every day for `counted` days, then `empty` days Google hasn't counted, to 27 December. */
  const steady = (counted: number, empty: number) =>
    calls(null, days([...Array(counted).fill(2), ...Array(empty).fill(0)], "2026-12-27", empty));

  it.each([
    [0, "2026-12-21", "2026-12-27"],
    [4, "2026-12-17", "2026-12-23"],
    [7, "2026-12-14", "2026-12-20"],
  ])("%i newest days sent without a value: the week ends before them, with no drop", (empty, firstDay, lastDay) => {
    expect(steady(20, empty)).toEqual({ state: "read", title: null, firstDay, lastDay, count: 14, before: 14 });
  });

  it("the checks for 7 and 14 days run on the counted ones", () => {
    expect(steady(6, 8)).toEqual({ state: "none" });
    expect(steady(7, 7)).toMatchObject({ count: 14, before: null });
    expect(steady(13, 7)).toMatchObject({ count: 14, before: null });
    expect(steady(14, 7)).toMatchObject({ count: 14, before: 14 });
  });

  it("a newest day with a view and no call is counted: a real zero", () => {
    expect(calls(null, days([...Array(14).fill(2), 0], "2026-12-27", 0))).toMatchObject({ lastDay: "2026-12-27", count: 12, before: 14 });
  });

  it("nothing counted for more than 10 days before the week's end: a closed listing, whose old calls are no news", () => {
    expect(steady(20, 10)).toMatchObject({ lastDay: "2026-12-17", count: 14 });
    expect(steady(20, 11)).toEqual({ state: "none" });
    // The same when Google leaves those days out altogether.
    expect(calls(null, days(Array(20).fill(2), "2026-12-17"))).toMatchObject({ lastDay: "2026-12-17", count: 14 });
    expect(calls(null, days(Array(20).fill(2), "2026-12-16"))).toEqual({ state: "none" });
  });

  it("every day zero in every number: zero calls in both weeks, which the email leaves out", () => {
    expect(calls(null, days(Array(20).fill(0), "2026-12-27", 20))).toMatchObject({ count: 0, before: 0 });
  });
});

describe("readLastWeek", () => {
  const conn = (over: Record<string, unknown> = {}) => ({
    id: "conn-1",
    workspaceId: "ws-1",
    platform: "google_business_profile",
    accessToken: "gbp-access",
    refreshToken: "gbp-refresh",
    expiresAt: new Date(NOW.getTime() + HOUR),
    needsReconnect: false,
    metadata: { locationName: loc(1), locationTitle: "Shop 1" },
    ...over,
  });
  const listing = (count: number) => ({
    ok: true,
    locations: Array.from({ length: count }, (_, i) => ({ resourceName: loc(i + 1), title: `Shop ${i + 1}`, storeCode: null })),
    complete: true,
  });
  let nextId = 0;
  const review = (day: string, over: Record<string, unknown> = {}) => ({
    name: `${loc(1)}/reviews/r${++nextId}`,
    reviewer: { displayName: "Pat Private" },
    starRating: "FIVE",
    comment: "Secret words",
    createTime: `${day}T12:00:00Z`,
    updateTime: `${day}T12:00:00Z`,
    reviewReply: { comment: "Thanks", updateTime: `${day}T13:00:00Z` },
    ...over,
  });
  const page = (reviews: unknown[], nextPageToken?: string) =>
    new Response(JSON.stringify({ reviews, nextPageToken }), { status: 200 });
  const refusal = (status: number) => new Response(JSON.stringify({ error: { status: "X" } }), { status });
  const read = () => readLastWeek("ws-1", NOW, "UTC");
  let logs: ReturnType<typeof vi.spyOn>[];

  beforeEach(() => {
    for (const mock of Object.values(m)) mock.mockReset();
    vi.useFakeTimers({ now: NOW });
    abortSignalTimeoutOnFakeClock();
    vi.stubGlobal("fetch", m.fetch);
    logs = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    m.connectionFindUnique.mockResolvedValue(conn());
    m.resultFindMany.mockResolvedValue([]);
    m.flagRejectedToken.mockResolvedValue("flagged");
    m.list.mockResolvedValue(listing(1));
    m.fetch.mockImplementation(async () => page([]));
    m.readListingNumbers.mockResolvedValue({ state: "read", title: "Shop 1", days: days(Array(14).fill(1)) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("posts: this workspace's successes of the week, a Feed and Story pair once", async () => {
    m.resultFindMany.mockResolvedValue([
      { postJobId: "feed", postJob: { storyOfPostJobId: null } },
      { postJobId: "feed", postJob: { storyOfPostJobId: null } },
      { postJobId: "story", postJob: { storyOfPostJobId: "feed" } },
      { postJobId: "other", postJob: { storyOfPostJobId: null } },
    ]);
    expect(await read()).toMatchObject({ posts: 2, firstDay: "2026-12-21", lastDay: "2026-12-27" });
    expect(m.resultFindMany.mock.calls[0][0].where).toEqual({
      workspaceId: "ws-1",
      status: "success",
      updatedAt: { gte: new Date("2026-12-21T00:00:00Z"), lt: new Date("2026-12-28T00:00:00Z") },
    });
  });

  it("no Google connection: no reviews, no calls, and Google isn't asked", async () => {
    m.connectionFindUnique.mockResolvedValue(null);
    m.readListingNumbers.mockResolvedValue({ state: "none" });
    expect(await read()).toMatchObject({ reviews: { state: "none" }, calls: { state: "none" }, hasLocation: false });
    expect(m.list).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.connectionFindUnique).toHaveBeenCalledWith({
      where: { workspaceId_platform: { workspaceId: "ws-1", platform: "google_business_profile" } },
    });
  });

  it("connected without a location: the reviews the dashboard counts for an owner, and no calls", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: {} }));
    m.readListingNumbers.mockResolvedValue({ state: "none" });
    m.fetch.mockResolvedValue(page([review("2026-12-22")]));
    expect(await read()).toMatchObject({
      reviews: { state: "read", week: { count: 1, atLeast: false } },
      calls: { state: "none" },
      hasLocation: false,
    });
  });

  it("the login lists no location: nothing to say about reviews", async () => {
    m.list.mockResolvedValue(listing(0));
    expect((await read()).reviews).toEqual({ state: "none" });
  });

  it("new in the week, new the week before and unanswered, added up over the watched locations", async () => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation(async (url: string) =>
      String(url).includes("locations/1/")
        ? page([review("2026-12-28"), review("2026-12-22", { reviewReply: undefined }), review("2026-12-15")])
        : page([review("2026-12-27"), review("2026-11-01", { reviewReply: undefined })]),
    );
    expect((await read()).reviews).toEqual({
      state: "read",
      failed: 0,
      omitted: 0,
      week: { count: 2, atLeast: false },
      before: { count: 1, atLeast: false },
      toAnswer: { count: 2, atLeast: false },
      answerAt: loc(1),
    });
  });

  it("12 watched locations: 2 are left out, and it says so", async () => {
    m.list.mockResolvedValue(listing(12));
    expect((await read()).reviews).toMatchObject({ state: "read", omitted: 2, failed: 0 });
    expect(m.fetch).toHaveBeenCalledTimes(10);
  });

  /** `unanswered` reviews without a reply and the rest of `size` with one. */
  const waiting = (unanswered: number, size: number) =>
    Array.from({ length: size }, (_, i) => review("2026-12-23", i < unanswered ? { reviewReply: undefined } : {}));

  it.each([
    ["only the second", [0, 1], loc(2)],
    ["both", [2, 1], loc(1)],
    ["none", [0, 0], null],
  ])("where to answer, a review waiting at %s: the first location that has one", async (_label, counts, answerAt) => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation(async (url: string) => page(waiting(counts[String(url).includes("locations/1/") ? 0 : 1], 3)));
    expect((await read()).reviews).toMatchObject({ answerAt });
  });

  it.each([
    ["50 of 50 and more behind", 50, 50, "next", { count: 50, atLeast: true }],
    ["50 of 50 and no more", 50, 50, undefined, { count: 50, atLeast: false }],
    ["47 of 50 and more behind", 47, 50, "next", { count: 47, atLeast: false }],
    ["an empty page with more behind", 0, 0, "next", { count: 0, atLeast: false }],
  ])("to answer: %s", async (_label, unanswered, size, next, toAnswer) => {
    m.fetch.mockResolvedValue(page(waiting(unanswered, size), next));
    expect((await read()).reviews).toMatchObject({ toAnswer });
  });

  it("to answer at two locations, one of them full: the sum is 'or more'", async () => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation(async (url: string) =>
      String(url).includes("locations/1/") ? page(waiting(50, 50), "next") : page(waiting(3, 5)),
    );
    expect((await read()).reviews).toMatchObject({ toAnswer: { count: 53, atLeast: true } });
  });

  it("50 reviews of the week and another page: at least 50", async () => {
    m.fetch.mockResolvedValue(page(Array.from({ length: 50 }, () => review("2026-12-23")), "next"));
    expect((await read()).reviews).toMatchObject({ week: { count: 50, atLeast: true }, before: { count: 0, atLeast: true } });
  });

  it("another page, but this one reaches back past both weeks: exact", async () => {
    m.fetch.mockResolvedValue(page([review("2026-12-23"), review("2026-12-01")], "next"));
    expect((await read()).reviews).toMatchObject({ week: { count: 1, atLeast: false }, before: { count: 0, atLeast: false } });
  });

  it("two locations and one fails: the other is counted, and the failure is told", async () => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation(async (url: string) =>
      String(url).includes("locations/1/") ? page([review("2026-12-22")]) : refusal(503),
    );
    expect((await read()).reviews).toMatchObject({ state: "read", failed: 1, week: { count: 1 } });
  });

  it.each([
    ["Google is down", 503, "try-later"],
    ["the location is lost", 404, "connection"],
  ])("every location fails, %s: a problem, never a zero", async (_label, status, problem) => {
    m.fetch.mockImplementation(async () => refusal(status));
    const week = await read();
    expect(week.reviews).toEqual({ state: "problem", problem });
    expect(week.calls.state).toBe("read");
  });

  it("Google refuses the sign-in: a connection problem, and the row is flagged", async () => {
    m.fetch.mockImplementation(async () => refusal(401));
    expect((await read()).reviews).toEqual({ state: "problem", problem: "connection" });
    expect(m.flagRejectedToken).toHaveBeenCalledTimes(1);
  });

  it("flagged for reconnecting already: a connection problem, and Google isn't asked", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ needsReconnect: true }));
    expect((await read()).reviews).toEqual({ state: "problem", problem: "connection" });
    expect(m.list).not.toHaveBeenCalled();
  });

  it.each([
    ["reconnect", "connection"],
    ["tryLater", "try-later"],
  ])("the listing fails with %s: %s", async (kind, problem) => {
    m.list.mockResolvedValue({ ok: false, kind, failure: new Error("x") });
    expect((await read()).reviews).toEqual({ state: "problem", problem });
  });

  it("reviews read and calls not", async () => {
    m.readListingNumbers.mockResolvedValue({ state: "problem", problem: "try-later" });
    expect(await read()).toMatchObject({
      reviews: { state: "read" },
      calls: { state: "problem", problem: "try-later" },
      hasLocation: true,
    });
  });

  it("asks for the calls of the 30 days ending yesterday", async () => {
    await read();
    expect(m.readListingNumbers).toHaveBeenCalledWith("ws-1", { start: "2026-11-28", end: "2026-12-27" });
  });

  it("the location list never comes: a problem within the budget", async () => {
    m.list.mockImplementation(() => new Promise(() => {}));
    const week = read();
    await vi.advanceTimersByTimeAsync(WATCHED_REVIEWS_BUDGET_MS);
    expect((await week).reviews).toEqual({ state: "problem", problem: "try-later" });
    expect(WATCHED_REVIEWS_BUDGET_MS).toBe(20_000);
  });

  it("a location list that takes 6 seconds: the reviews are still counted", async () => {
    m.list.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return listing(1);
    });
    m.fetch.mockImplementation(async () => page([review("2026-12-22")]));
    const week = read();
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await week).reviews).toMatchObject({ state: "read", week: { count: 1 } });
  });

  it("each request gets 10 seconds: the token's, the list's and the reviews'", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt: new Date(NOW.getTime() - HOUR) }));
    m.refreshConnection.mockResolvedValue(conn());
    m.fetch.mockImplementation(headersNeverCome);
    const week = read();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await week).reviews).toEqual({ state: "problem", problem: "try-later" });
    expect(m.refreshConnection.mock.calls[0][2]).toEqual({ deadline: NOW.getTime() + 10_000 });
    expect(m.list.mock.calls[0][2]).toEqual({ deadline: NOW.getTime() + 19_500, timeoutMs: 10_000 });
  });

  it("one location's reviews never come: the other is still counted, within the budget", async () => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation((url: string, init?: RequestInit) =>
      String(url).includes("locations/1/") ? Promise.resolve(page([review("2026-12-22")])) : headersNeverCome(url, init),
    );
    const week = read();
    await vi.advanceTimersByTimeAsync(WATCHED_REVIEWS_BUDGET_MS);
    expect((await week).reviews).toMatchObject({ state: "read", failed: 1, week: { count: 1 } });
  });

  it("never logs a reviewer, a review or a location's name", async () => {
    m.list.mockResolvedValue(listing(2));
    m.fetch.mockImplementation(async (url: string) =>
      String(url).includes("locations/1/") ? page([review("2026-12-22")]) : refusal(404),
    );
    await read();
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    for (const secret of ["Pat Private", "Secret words", "Shop 1", "Shop 2", "locations/"]) expect(logged).not.toContain(secret);
  });
});
