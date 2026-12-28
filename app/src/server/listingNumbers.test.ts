import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { abortSignalTimeoutOnFakeClock, bodyBreaksOff, bodyNeverEnds, headersNeverCome } from "@/lib/stallingFetch.testkit";

const m = vi.hoisted(() => ({
  connectionFindUnique: vi.fn(),
  checkRateLimit: vi.fn(),
  refreshConnection: vi.fn(),
  refreshGoogle: vi.fn(),
  resolveLocation: vi.fn(),
  flagRejectedToken: vi.fn(),
  fetch: vi.fn(),
}));

// Only a read of the connection exists here: any write to the database throws.
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findUnique: m.connectionFindUnique } } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@/server/platforms/connectionRefresh", () => ({ refreshConnectionToken: m.refreshConnection }));
vi.mock("@/server/platforms/googleTokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/googleTokens")>()),
  refreshGoogleToken: m.refreshGoogle,
}));
vi.mock("@/server/platforms/gbpLocation", () => ({ resolveGbpLocationName: m.resolveLocation }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: m.flagRejectedToken,
}));

import {
  LISTING_NUMBERS_BUDGET_MS,
  LISTING_READS_PER_WINDOW,
  LISTING_READS_WINDOW_MS,
  STORE_CODE_READS_PER_WINDOW,
  buildListingMetricsUrl,
  listingMetricsRange,
  parseListingMetrics,
  readListingNumbers,
} from "./listingNumbers";

/**
 * The Google listing's daily numbers, read from Google when a screen or an
 * email needs them and never stored: Google's Business Profile API policy lets
 * an app keep its data for 30 days at most.
 */

const NOW = new Date("2026-12-28T15:00:00.000Z");
const HOUR = 3_600_000;
const WS = "ws-1";
const LOCATION = "accounts/1/locations/22";
const RANGE = { start: "2026-12-20", end: "2026-12-27" };
// A missing time limit must be a quick red test, never a hung run.
const STALL_TEST_TIMEOUT_MS = 5_000;

function conn(over: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    workspaceId: WS,
    platform: "google_business_profile",
    accessToken: "gbp-access",
    refreshToken: "gbp-refresh",
    expiresAt: new Date(NOW.getTime() + HOUR),
    needsReconnect: false,
    metadata: { locationName: LOCATION, locationTitle: "Surf Co" },
    ...over,
  };
}

function date(key: string) {
  const [year, month, day] = key.split("-").map(Number);
  return { year, month, day };
}

/** A Google answer: per metric, the dated values in order. */
function answer(series: Record<string, Array<[string, string | number | undefined]>>) {
  return {
    multiDailyMetricTimeSeries: [
      {
        dailyMetricTimeSeries: Object.entries(series).map(([dailyMetric, points]) => ({
          dailyMetric,
          timeSeries: {
            datedValues: points.map(([day, value]) => (value === undefined ? { date: date(day) } : { date: date(day), value })),
          },
        })),
      },
    ],
  };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const refused = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
/** Google's error body, with the reason of its ErrorInfo detail. */
const withReason = (reason: string) => ({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason }] } });

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  vi.useFakeTimers({ now: NOW });
  abortSignalTimeoutOnFakeClock();
  vi.stubGlobal("fetch", m.fetch);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  m.connectionFindUnique.mockResolvedValue(conn());
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.resolveLocation.mockImplementation(async (_token: string, name: string) => name);
  m.flagRejectedToken.mockResolvedValue("flagged");
  m.fetch.mockImplementation(async () => ok(answer({ CALL_CLICKS: [["2026-12-27", "1"]] })));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("listingMetricsRange", () => {
  it("is the last days up to yesterday (UTC): today's numbers are never in yet", () => {
    expect(listingMetricsRange(NOW, 1)).toEqual({ start: "2026-12-27", end: "2026-12-27" });
    expect(listingMetricsRange(NOW, 90)).toEqual({ start: "2026-09-29", end: "2026-12-27" });
  });
});

describe("buildListingMetricsUrl", () => {
  it("names the location as locations/{id} on the Performance API host, with every metric and the range", () => {
    const url = new URL(buildListingMetricsUrl("22", { start: "2026-10-31", end: "2026-11-09" }));
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://businessprofileperformance.googleapis.com/v1/locations/22:fetchMultiDailyMetricsTimeSeries",
    );
    expect(url.searchParams.getAll("dailyMetrics")).toEqual([
      "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH",
      "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
      "BUSINESS_IMPRESSIONS_DESKTOP_MAPS",
      "BUSINESS_IMPRESSIONS_MOBILE_MAPS",
      "CALL_CLICKS",
      "BUSINESS_DIRECTION_REQUESTS",
      "WEBSITE_CLICKS",
    ]);
    expect(Object.fromEntries([...url.searchParams].filter(([key]) => key.startsWith("dailyRange")))).toEqual({
      "dailyRange.start_date.year": "2026",
      "dailyRange.start_date.month": "10",
      "dailyRange.start_date.day": "31",
      "dailyRange.end_date.year": "2026",
      "dailyRange.end_date.month": "11",
      "dailyRange.end_date.day": "9",
    });
  });
});

describe("parseListingMetrics", () => {
  const range = { start: "2026-11-01", end: "2026-11-09" };

  it("adds desktop and mobile into Search and Maps views and reads each count", () => {
    const days = parseListingMetrics(
      answer({
        BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: [["2026-11-08", "3"]],
        BUSINESS_IMPRESSIONS_MOBILE_SEARCH: [["2026-11-08", "4"]],
        BUSINESS_IMPRESSIONS_DESKTOP_MAPS: [["2026-11-08", "5"]],
        BUSINESS_IMPRESSIONS_MOBILE_MAPS: [["2026-11-08", "6"]],
        CALL_CLICKS: [["2026-11-08", "2"]],
        BUSINESS_DIRECTION_REQUESTS: [["2026-11-08", "7"]],
        WEBSITE_CLICKS: [["2026-11-08", "8"]],
      }),
      range,
    );
    expect(days).toEqual([
      { day: "2026-11-08", searchViews: 7, mapsViews: 11, calls: 2, directionRequests: 7, websiteClicks: 8 },
    ]);
  });

  it("reads a day with no value as zero (Google leaves out zeros)", () => {
    const days = parseListingMetrics(answer({ CALL_CLICKS: [["2026-11-07", undefined], ["2026-11-08", "2"]] }), range);
    expect(days.map((d) => [d.day, d.calls])).toEqual([
      ["2026-11-07", 0],
      ["2026-11-08", 2],
    ]);
  });

  it("reads a metric missing from the answer as zero", () => {
    const [day] = parseListingMetrics(answer({ CALL_CLICKS: [["2026-11-08", "2"]] }), range);
    expect(day).toEqual({ day: "2026-11-08", searchViews: 0, mapsViews: 0, calls: 2, directionRequests: 0, websiteClicks: 0 });
  });

  it("reads values that arrive as strings or numbers, and ignores ones that are not counts", () => {
    const [day] = parseListingMetrics(
      answer({ CALL_CLICKS: [["2026-11-08", "12"]], WEBSITE_CLICKS: [["2026-11-08", 3]], BUSINESS_DIRECTION_REQUESTS: [["2026-11-08", "x"]] }),
      range,
    );
    expect(day).toMatchObject({ calls: 12, websiteClicks: 3, directionRequests: 0 });
  });

  it("fills the days between the first and last day Google answered, and invents none outside", () => {
    const days = parseListingMetrics(answer({ CALL_CLICKS: [["2026-11-05", "1"], ["2026-11-07", "1"]] }), range);
    expect(days.map((d) => d.day)).toEqual(["2026-11-05", "2026-11-06", "2026-11-07"]);
  });

  it("is empty when Google answered no day", () => {
    expect(parseListingMetrics({}, range)).toEqual([]);
    expect(parseListingMetrics(answer({ CALL_CLICKS: [] }), range)).toEqual([]);
  });

  it("ignores days outside the range asked for and month-only dates", () => {
    const body = answer({ CALL_CLICKS: [["2026-10-20", "9"], ["2026-11-08", "1"]] });
    body.multiDailyMetricTimeSeries[0].dailyMetricTimeSeries[0].timeSeries.datedValues.push({
      date: { year: 2026, month: 11 } as never,
      value: "50",
    });
    expect(parseListingMetrics(body, range).map((d) => [d.day, d.calls])).toEqual([["2026-11-08", 1]]);
  });
});

describe("readListingNumbers", () => {
  it("asks Google for the workspace's chosen listing and the days asked for, and hands back the days", async () => {
    m.fetch.mockResolvedValue(ok(answer({ CALL_CLICKS: [["2026-12-26", "2"], ["2026-12-27", "3"]] })));

    const numbers = await readListingNumbers(WS, RANGE);

    expect(numbers).toEqual({
      state: "read",
      title: "Surf Co",
      days: [
        { day: "2026-12-26", searchViews: 0, mapsViews: 0, calls: 2, directionRequests: 0, websiteClicks: 0 },
        { day: "2026-12-27", searchViews: 0, mapsViews: 0, calls: 3, directionRequests: 0, websiteClicks: 0 },
      ],
    });
    expect(m.connectionFindUnique).toHaveBeenCalledExactlyOnceWith({
      where: { workspaceId_platform: { workspaceId: WS, platform: "google_business_profile" } },
    });
    expect(m.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = m.fetch.mock.calls[0];
    expect(String(url)).toBe(buildListingMetricsUrl("22", RANGE));
    expect(init.headers.Authorization).toBe("Bearer gbp-access");
    // Nothing is kept: not in the database (see the mock above), nor in the host's fetch cache.
    expect(init.cache).toBe("no-store");
  });

  it("has no title when none is saved with the location", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: LOCATION } }));
    expect(await readListingNumbers(WS, RANGE)).toMatchObject({ state: "read", title: null });
  });

  it("looks a store code up first, within the same time limit", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: "SURF-01" } }));
    m.resolveLocation.mockResolvedValue("accounts/7/locations/333");
    await readListingNumbers(WS, RANGE);
    // Three accounts at once, so a login with many of them still fits the time.
    expect(m.resolveLocation).toHaveBeenCalledWith(
      "gbp-access",
      "SURF-01",
      NOW.getTime() + LISTING_NUMBERS_BUDGET_MS,
      undefined,
      3,
    );
    expect(String(m.fetch.mock.calls[0][0])).toContain("/v1/locations/333:");
  });

  it("is a read with no days when Google has none for that range", async () => {
    m.fetch.mockResolvedValue(ok({}));
    expect(await readListingNumbers(WS, RANGE)).toEqual({ state: "read", title: "Surf Co", days: [] });
  });

  it.each([
    ["no Google connection", null],
    ["no location chosen", conn({ metadata: {} })],
    ["a blank location", conn({ metadata: { locationName: "  " } })],
    ["no metadata at all", conn({ metadata: null })],
  ])("has nothing to read with %s, and asks nobody", async (_label, connection) => {
    m.connectionFindUnique.mockResolvedValue(connection);
    expect(await readListingNumbers(WS, RANGE)).toEqual({ state: "none" });
    expect(m.checkRateLimit).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
  });

  // Every surface shares it: a client link opened over and over can't use up
  // the app's allowance at Google.
  it("counts one limit per workspace, and over it says try later without asking Google", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 90 });
    expect(await readListingNumbers(WS, RANGE)).toEqual({ state: "problem", problem: "try-later" });
    expect(m.checkRateLimit).toHaveBeenCalledExactlyOnceWith({
      userId: `workspace:${WS}`,
      route: "google-listing-numbers",
      limit: LISTING_READS_PER_WINDOW,
      windowMs: LISTING_READS_WINDOW_MS,
    });
    expect([LISTING_READS_PER_WINDOW, LISTING_READS_WINDOW_MS]).toEqual([60, 600_000]);
    expect(m.fetch).not.toHaveBeenCalled();
  });

  // Each of its reads asks Google for the accounts and for every account's locations first.
  it("allows a location saved by its store code fewer reads", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: "SURF-01" } }));
    m.resolveLocation.mockResolvedValue(LOCATION);
    await readListingNumbers(WS, RANGE);
    expect(m.checkRateLimit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ limit: STORE_CODE_READS_PER_WINDOW, windowMs: LISTING_READS_WINDOW_MS }),
    );
    expect(STORE_CODE_READS_PER_WINDOW).toBe(20);
  });

  it("fails as a whole when the database can't be read, as the rest of a report does", async () => {
    m.connectionFindUnique.mockRejectedValue(new Error("db down"));
    await expect(readListingNumbers(WS, RANGE)).rejects.toThrow("db down");
  });
});

describe("readListingNumbers and the Google sign-in", () => {
  const SENT = { id: "conn-1", accessToken: "gbp-access", refreshToken: "gbp-refresh" };
  const DEADLINE = NOW.getTime() + LISTING_NUMBERS_BUDGET_MS;
  const CONNECTION = { state: "problem", problem: "connection" };
  const TRY_LATER = { state: "problem", problem: "try-later" };

  it.each([
    ["Google already refused it", conn({ needsReconnect: true })],
    ["no token is stored", conn({ accessToken: null, refreshToken: null, expiresAt: null })],
  ])("asks nobody when %s, and says the connection needs a look", async (_label, connection) => {
    m.connectionFindUnique.mockResolvedValue(connection);
    expect(await readListingNumbers(WS, RANGE)).toEqual(CONNECTION);
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("refreshes a token about to run out first, under the same time limit", async () => {
    const soon = conn({ expiresAt: new Date(NOW.getTime() + 4 * 60_000) });
    m.connectionFindUnique.mockResolvedValue(soon);
    m.refreshConnection.mockResolvedValue(conn({ accessToken: "fresh" }));

    expect(await readListingNumbers(WS, RANGE)).toMatchObject({ state: "read" });

    expect(m.refreshConnection).toHaveBeenCalledExactlyOnceWith(soon, expect.any(Function), { deadline: DEADLINE });
    await m.refreshConnection.mock.calls[0][1](soon);
    expect(m.refreshGoogle).toHaveBeenCalledExactlyOnceWith(soon, { deadline: DEADLINE });
    expect(m.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer fresh");
  });

  it("a 401 flags the sign-in with the tokens it sent, so Settings asks for a reconnect", async () => {
    m.fetch.mockResolvedValue(refused(401));
    expect(await readListingNumbers(WS, RANGE)).toEqual(CONNECTION);
    expect(m.flagRejectedToken).toHaveBeenCalledExactlyOnceWith(SENT, "GOOGLE_API_TOKEN_REJECTED");
  });

  it("a 401 while a store code is looked up flags it too", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ metadata: { locationName: "STORE-1" } }));
    m.resolveLocation.mockRejectedValue(Object.assign(new Error("Google list failed"), { status: 401 }));
    expect(await readListingNumbers(WS, RANGE)).toEqual(CONNECTION);
    expect(m.flagRejectedToken).toHaveBeenCalledExactlyOnceWith(SENT, "GOOGLE_API_TOKEN_REJECTED");
  });

  // The early refresh failed and the token ran out on the way: refreshed once
  // and asked once more; nothing is flagged.
  it("a 401 on a token that ran out on the way is refreshed and asked again, and flags nothing", async () => {
    const expiresAt = new Date(NOW.getTime() + 2_000);
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt }));
    m.refreshConnection
      .mockRejectedValueOnce(Object.assign(new Error("down"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 }))
      .mockResolvedValueOnce(conn({ accessToken: "gbp-access-2" }));
    m.fetch
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date(expiresAt.getTime() + 1_000));
        return refused(401);
      })
      .mockImplementationOnce(async () => ok(answer({ CALL_CLICKS: [["2026-12-27", "1"]] })));

    expect(await readListingNumbers(WS, RANGE)).toMatchObject({ state: "read" });

    expect(m.fetch.mock.calls.map((call) => call[1].headers.Authorization)).toEqual(["Bearer gbp-access", "Bearer gbp-access-2"]);
    expect(m.flagRejectedToken).not.toHaveBeenCalled();
  });

  it("an expired sign-in Google won't renew needs a look; one it can't renew just now is try later", async () => {
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt: new Date(NOW.getTime() - 1) }));
    m.refreshConnection.mockRejectedValueOnce(
      Object.assign(new Error("refused"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 400, oauthError: "invalid_grant" }),
    );
    expect(await readListingNumbers(WS, RANGE)).toEqual(CONNECTION);

    m.refreshConnection.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 }));
    expect(await readListingNumbers(WS, RANGE)).toEqual(TRY_LATER);
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["403, the account doesn't manage the listing", () => refused(403, withReason("IAM_PERMISSION_DENIED")), CONNECTION, false],
    ["403, a missing permission", () => refused(403, withReason("ACCESS_TOKEN_SCOPE_INSUFFICIENT")), CONNECTION, true],
    ["404, the listing is gone", () => refused(404), CONNECTION, false],
    ["403, our own API setup", () => refused(403, withReason("SERVICE_DISABLED")), TRY_LATER, false],
    ["403 whose body broke off", () => bodyBreaksOff(403), TRY_LATER, false],
    ["429", () => refused(429), TRY_LATER, false],
    ["503", () => refused(503), TRY_LATER, false],
    ["400", () => refused(400), TRY_LATER, false],
  ])("%s", async (_label, response, expected, flags) => {
    m.fetch.mockImplementation(async () => response());
    expect(await readListingNumbers(WS, RANGE)).toEqual(expected);
    expect(m.flagRejectedToken).toHaveBeenCalledTimes(flags ? 1 : 0);
  });

  it("no answer at all is try later", async () => {
    m.fetch.mockRejectedValue(new TypeError("fetch failed"));
    expect(await readListingNumbers(WS, RANGE)).toEqual(TRY_LATER);
  });

  it("a store code that names no location any more needs a look: retrying never helps", async () => {
    m.resolveLocation.mockRejectedValue(Object.assign(new Error("none"), { code: "GBP_STORE_CODE_NOT_FOUND" }));
    expect(await readListingNumbers(WS, RANGE)).toEqual(CONNECTION);
  });

  it("logs the kind and the status, never the location, the title or a token", async () => {
    m.fetch.mockResolvedValue(refused(500, { error: { message: `${LOCATION} Surf Co` } }));
    await readListingNumbers(WS, RANGE);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("GBP_LISTING_METRICS_FETCH_FAILED");
    expect(logged).toContain("500");
    for (const word of ["locations/22", "Surf Co", "gbp-access", "gbp-refresh"]) expect(logged).not.toContain(word);
  });
});

// A page or an email waits for this read, so all of it (refresh, store code,
// numbers) fits one limit.
describe("readListingNumbers: how long it may take", () => {
  /** The outcome so far, or "still waiting". */
  async function outcomeAfter(read: Promise<unknown>, ms: number): Promise<unknown> {
    const settled = read.then((value) => value, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(ms);
    return Promise.race([settled, Promise.resolve("still waiting")]);
  }

  it("is ten seconds", () => expect(LISTING_NUMBERS_BUDGET_MS).toBe(10_000));

  it.each([
    ["headers never come", headersNeverCome],
    ["a body never ends", bodyNeverEnds],
  ])("gives up at the limit when %s", async (_label, stall) => {
    m.fetch.mockImplementation(stall);
    const read = readListingNumbers(WS, RANGE);
    expect(await outcomeAfter(read, LISTING_NUMBERS_BUDGET_MS - 1)).toBe("still waiting");
    expect(await outcomeAfter(read, 1)).toEqual({ state: "problem", problem: "try-later" });
  }, STALL_TEST_TIMEOUT_MS);

  it("a slow refresh takes from the same ten seconds", async () => {
    const after = (ms: number) => () =>
      new Promise((resolve) => setTimeout(() => resolve(conn({ accessToken: "fresh" })), ms));
    m.connectionFindUnique.mockResolvedValue(conn({ expiresAt: new Date(NOW.getTime() - 1) }));
    m.fetch.mockImplementation(headersNeverCome);

    m.refreshConnection.mockImplementationOnce(after(3_000));
    const read = readListingNumbers(WS, RANGE);
    expect(await outcomeAfter(read, 9_999)).toBe("still waiting");
    expect(await outcomeAfter(read, 1)).toEqual({ state: "problem", problem: "try-later" });
    expect(m.fetch).toHaveBeenCalledTimes(1);

    // Too little left for an answer: Google isn't asked.
    m.refreshConnection.mockImplementationOnce(after(6_000));
    expect(await outcomeAfter(readListingNumbers(WS, RANGE), 6_000)).toEqual({ state: "problem", problem: "try-later" });
    expect(m.fetch).toHaveBeenCalledTimes(1);
  }, STALL_TEST_TIMEOUT_MS);
});
