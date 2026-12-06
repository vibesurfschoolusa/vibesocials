import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  connectionFindMany: vi.fn(),
  connectionFindUnique: vi.fn(),
  connectionUpdate: vi.fn(),
  memberFindMany: vi.fn(),
}));
const { sendEmailMock, loggerMock, fetchReviewsMock, refreshMock, listMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  loggerMock: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  fetchReviewsMock: vi.fn(),
  refreshMock: vi.fn(),
  listMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: {
      findMany: db.connectionFindMany,
      findUnique: db.connectionFindUnique,
      update: db.connectionUpdate,
    },
    workspaceMember: { findMany: db.memberFindMany },
  },
}));
// Only the transport is replaced; the error classes stay real (see problemDigest.test.ts).
vi.mock("@/server/notifications/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/email")>()),
  sendEmail: sendEmailMock,
}));
// The Google calls are replaced; the location rules (watched, saved first) stay real.
vi.mock("@/server/googleReviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/googleReviews")>()),
  fetchReviews: fetchReviewsMock,
  refreshAccessToken: refreshMock,
}));
vi.mock("@/app/api/connections/google_business_profile/gbpLocations", () => ({
  listGbpLocationsWithToken: listMock,
}));
vi.mock("@/lib/logger", () => ({ logger: loggerMock }));
const { flagRejectedTokenMock } = vi.hoisted(() => ({ flagRejectedTokenMock: vi.fn() }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));

import { RetryAfterError } from "inngest";

import type { GoogleReview } from "@/server/googleReviews";
import { EmailRetryableError } from "@/server/notifications/email";

import {
  REVIEW_ALERT_MAX_EMAILS_PER_RUN,
  REVIEW_ALERT_FETCH_BUDGET_MS,
  REVIEW_CHECK_BUDGET_MS,
  REVIEW_CHECK_PARALLEL,
  checkReviewConnections,
  collectReviewAlertConnections,
  findNewReviews,
  saveReviewMarkerIfUnchanged,
  seenThroughFor,
  sendReviewAlerts,
  type ReviewAlert,
} from "./reviewAlerts";

const NOW = new Date("2026-11-10T13:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const LOCATION = "accounts/1/locations/22";
const OTHER_LOCATION = "accounts/1/locations/99";

function review(id: string, createTime: string, over: Partial<GoogleReview> = {}): GoogleReview {
  return {
    name: `${LOCATION}/reviews/${id}`,
    reviewId: id,
    reviewer: { displayName: `Reviewer ${id}`, isAnonymous: false },
    starRating: "FIVE",
    comment: `Comment ${id}`,
    createTime,
    updateTime: createTime,
    ...over,
  };
}

interface Row {
  id: string;
  workspaceId: string;
  platform: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  needsReconnect: boolean;
  metadata: Record<string, unknown> | null;
  workspace: { name: string };
}

function row(over: Partial<Row> = {}): Row {
  return {
    id: "conn-1",
    workspaceId: "ws-1",
    platform: "google_business_profile",
    accessToken: "gbp-access",
    refreshToken: "gbp-refresh",
    expiresAt: new Date(NOW.getTime() + HOUR),
    needsReconnect: false,
    metadata: {
      locationName: LOCATION,
      locationTitle: "Surf Co",
      reviewsSeenThrough: "2026-11-09T10:00:00Z",
      reviewsSeenFor: LOCATION,
    },
    workspace: { name: "Surf Workspace" },
    ...over,
  };
}

/** The rows by id: the check, the send step and the guarded write all read them. */
function useRows(rows: Row[]) {
  db.connectionFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    const found = rows.find((r) => r.id === where.id);
    return found ? { ...found } : null;
  });
}

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  for (const mock of [sendEmailMock, fetchReviewsMock, refreshMock, listMock]) mock.mockReset();
  for (const mock of Object.values(loggerMock)) mock.mockReset();
  db.connectionUpdate.mockResolvedValue({});
  db.memberFindMany.mockResolvedValue([]);
  sendEmailMock.mockResolvedValue(undefined);
  fetchReviewsMock.mockResolvedValue([]);
  // The suites written before F2 run with the listing down: the saved location
  // only, as the job checked before it read the watched ones.
  listMock.mockResolvedValue({ ok: false, kind: "tryLater", failure: new Error("Google down") });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("findNewReviews", () => {
  it("on the first check only sets the marker, to the newest review, and reports nothing", () => {
    const result = findNewReviews(
      [review("a", "2026-11-01T00:00:00Z"), review("b", "2026-11-05T00:00:00Z")],
      null,
      NOW,
    );
    expect(result).toEqual({ newReviews: [], seenThrough: "2026-11-05T00:00:00Z", firstCheck: true });
  });

  it("on the first check of a listing with no reviews sets the marker to now", () => {
    expect(findNewReviews([], null, NOW)).toEqual({
      newReviews: [],
      seenThrough: NOW.toISOString(),
      firstCheck: true,
    });
  });

  it("later reports only reviews created after the marker, newest first, and moves the marker to the newest", () => {
    const result = findNewReviews(
      [
        review("old", "2026-11-08T00:00:00Z"),
        review("new1", "2026-11-09T12:00:00Z"),
        review("new2", "2026-11-10T08:00:00.123456789Z"),
      ],
      "2026-11-09T10:00:00Z",
      NOW,
    );
    expect(result.newReviews.map((r) => r.reviewId)).toEqual(["new2", "new1"]);
    expect(result.seenThrough).toBe("2026-11-10T08:00:00.123456789Z");
    expect(result.firstCheck).toBe(false);
  });

  it("does not report an old review that was edited since", () => {
    const edited = review("old", "2026-11-01T00:00:00Z", { updateTime: "2026-11-10T09:00:00Z" });
    expect(findNewReviews([edited], "2026-11-09T10:00:00Z", NOW)).toEqual({
      newReviews: [],
      seenThrough: "2026-11-09T10:00:00Z",
      firstCheck: false,
    });
  });

  it("does not report the review the marker points at", () => {
    const result = findNewReviews([review("a", "2026-11-09T10:00:00Z")], "2026-11-09T10:00:00Z", NOW);
    expect(result.newReviews).toEqual([]);
  });
});

describe("seenThroughFor", () => {
  it("is the marker saved for this location", () => {
    expect(seenThroughFor({ reviewsSeenThrough: "2026-11-09T10:00:00Z", reviewsSeenFor: LOCATION }, LOCATION)).toBe(
      "2026-11-09T10:00:00Z",
    );
  });

  it("is missing for a marker saved for another location", () => {
    expect(
      seenThroughFor({ reviewsSeenThrough: "2026-11-09T10:00:00Z", reviewsSeenFor: OTHER_LOCATION }, LOCATION),
    ).toBeNull();
  });

  it("is missing for a marker with no location recorded", () => {
    expect(seenThroughFor({ reviewsSeenThrough: "2026-11-09T10:00:00Z" }, LOCATION)).toBeNull();
  });
});

describe("saveReviewMarkerIfUnchanged", () => {
  it("merges the marker and its location onto the metadata as it is now, keeping what else was written", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: LOCATION, newReviewUri: "https://g.page/r/x/review" },
    });

    await expect(
      saveReviewMarkerIfUnchanged("conn-1", LOCATION, { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW }),
    ).resolves.toBe(true);
    expect(db.connectionUpdate).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: {
        metadata: {
          locationName: LOCATION,
          newReviewUri: "https://g.page/r/x/review",
          reviewsSeenThrough: "2026-11-10T08:00:00Z",
          reviewsSeenFor: LOCATION,
          reviewsSeen: { [LOCATION]: "2026-11-10T08:00:00Z" },
          reviewsCheckedAt: NOW.toISOString(),
        },
      },
    });
  });

  // F2: a location that is no longer saved but still watched (no list: all)
  // keeps its own marker; the legacy pair stays the saved location's.
  it("for a location still watched but no longer saved, writes only its own marker", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: OTHER_LOCATION, reviewsSeenThrough: "2026-11-01T00:00:00Z", reviewsSeenFor: OTHER_LOCATION },
    });

    await expect(
      saveReviewMarkerIfUnchanged("conn-1", LOCATION, { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW }),
    ).resolves.toBe(true);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toEqual({
      locationName: OTHER_LOCATION,
      reviewsSeenThrough: "2026-11-01T00:00:00Z",
      reviewsSeenFor: OTHER_LOCATION,
      reviewsSeen: { [LOCATION]: "2026-11-10T08:00:00Z" },
      reviewsCheckedAt: NOW.toISOString(),
    });
  });

  it("writes nothing when the location is neither saved nor watched any more", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: OTHER_LOCATION, watchedLocations: [OTHER_LOCATION] },
    });

    await expect(
      saveReviewMarkerIfUnchanged("conn-1", LOCATION, { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW }),
    ).resolves.toBe(false);
    expect(db.connectionUpdate).not.toHaveBeenCalled();
  });

  it("writes nothing for a connection removed meanwhile", async () => {
    db.connectionFindUnique.mockResolvedValue(null);

    await expect(saveReviewMarkerIfUnchanged("conn-1", LOCATION, { checkedAt: NOW })).resolves.toBe(false);
    expect(db.connectionUpdate).not.toHaveBeenCalled();
  });

  it("never moves a marker that another run moved further back", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: LOCATION, reviewsSeenThrough: "2026-11-10T12:00:00Z", reviewsSeenFor: LOCATION },
    });

    await saveReviewMarkerIfUnchanged("conn-1", LOCATION, { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW });

    expect(db.connectionUpdate.mock.calls[0][0].data.metadata.reviewsSeenThrough).toBe("2026-11-10T12:00:00Z");
  });

  it("replaces a later marker that was saved for another location", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: LOCATION, reviewsSeenThrough: "2026-11-10T12:00:00Z", reviewsSeenFor: OTHER_LOCATION },
    });

    await saveReviewMarkerIfUnchanged("conn-1", LOCATION, { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW });

    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toMatchObject({
      reviewsSeenThrough: "2026-11-10T08:00:00Z",
      reviewsSeenFor: LOCATION,
    });
  });

  it("only stamps the check time when given no marker", async () => {
    db.connectionFindUnique.mockResolvedValue({
      metadata: { locationName: LOCATION, reviewsSeenThrough: "2026-11-09T10:00:00Z", reviewsSeenFor: LOCATION },
    });

    await saveReviewMarkerIfUnchanged("conn-1", LOCATION, { checkedAt: NOW });

    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toEqual({
      locationName: LOCATION,
      reviewsSeenThrough: "2026-11-09T10:00:00Z",
      reviewsSeenFor: LOCATION,
      reviewsCheckedAt: NOW.toISOString(),
    });
  });
});

describe("collectReviewAlertConnections", () => {
  it("lists Google connections, never-checked first, then oldest checked first", async () => {
    db.connectionFindMany.mockResolvedValue([
      { id: "recent", metadata: { reviewsCheckedAt: "2026-11-09T13:00:00Z" } },
      { id: "never", metadata: { locationName: LOCATION } },
      { id: "older", metadata: { reviewsCheckedAt: "2026-11-08T13:00:00Z" } },
      { id: "no-metadata", metadata: null },
    ]);

    await expect(collectReviewAlertConnections()).resolves.toEqual(["never", "no-metadata", "older", "recent"]);
    expect(db.connectionFindMany.mock.calls[0][0]).toEqual({
      where: { platform: "google_business_profile" },
      select: { id: true, metadata: true },
      orderBy: { id: "asc" },
    });
  });
});

describe("checkReviewConnections", () => {
  // The token check reads the real clock (googleTokenExpiresSoon), so the clock
  // stands at the run's NOW unless a test moves it.
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });

  // R23 client-journey L1: a token in its last 5 minutes is refreshed first.
  it("refreshes a token with 4 minutes left, and leaves one with 10 minutes alone", async () => {
    const soon = row({ id: "soon", expiresAt: new Date(NOW.getTime() + 4 * 60_000) });
    const later = row({ id: "later", expiresAt: new Date(NOW.getTime() + 10 * 60_000) });
    useRows([soon, later]);
    refreshMock.mockResolvedValue({ ...soon, accessToken: "gbp-access-2" });

    await checkReviewConnections(["soon", "later"], NOW);

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(refreshMock.mock.calls[0][0].id).toBe("soon");
    // R118-S 2: the two are checked side by side, so the reads come in either order.
    expect(fetchReviewsMock.mock.calls.map((call) => call[0]).sort()).toEqual(["gbp-access", "gbp-access-2"]);
  });

  it("a failed refresh with 4 minutes left checks with the stored token", async () => {
    useRows([row({ expiresAt: new Date(NOW.getTime() + 4 * 60_000) })]);
    refreshMock.mockRejectedValue(Object.assign(new Error("down"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 }));

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(fetchReviewsMock.mock.calls[0][0]).toBe("gbp-access");
    expect(result.failed).toBe(0);
  });

  it("judges the token by the clock, not the run's collect-time now", async () => {
    // Fine at collect time (10 minutes left), 4 minutes left when the check reaches it.
    const expiring = row({ expiresAt: new Date(NOW.getTime() + 10 * 60_000) });
    useRows([expiring]);
    refreshMock.mockResolvedValue({ ...expiring, accessToken: "gbp-access-2" });
    vi.setSystemTime(new Date(NOW.getTime() + 6 * 60_000));

    await checkReviewConnections(["conn-1"], NOW);

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewsMock.mock.calls[0][0]).toBe("gbp-access-2");
  });

  it("returns ids and counts only, no review text, and leaves the marker for the send step", async () => {
    useRows([row()]);
    fetchReviewsMock.mockResolvedValue([
      review("old", "2026-11-08T00:00:00Z"),
      review("new", "2026-11-10T08:00:00Z", { starRating: "FOUR" }),
    ]);

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(fetchReviewsMock).toHaveBeenCalledWith("gbp-access", LOCATION, { newestFirst: true });
    expect(result.alerts).toEqual([
      {
        connectionId: "conn-1",
        workspaceId: "ws-1",
        locationName: LOCATION,
        savedAs: LOCATION,
        watched: null,
        seenThrough: "2026-11-10T08:00:00Z",
        count: 1,
        reviewIds: ["new"],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("Comment");
    expect(JSON.stringify(result)).not.toContain("Reviewer");
    expect(db.connectionUpdate).not.toHaveBeenCalled();
  });

  it("keeps at most 10 review ids, newest first, and the full count", async () => {
    useRows([row()]);
    fetchReviewsMock.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => review(`r${i}`, `2026-11-10T0${Math.floor(i / 10)}:${String(i % 10).padStart(2, "0")}:00Z`)),
    );

    const [alert] = (await checkReviewConnections(["conn-1"], NOW)).alerts;

    expect(alert.count).toBe(12);
    expect(alert.reviewIds).toEqual(["r11", "r10", "r9", "r8", "r7", "r6", "r5", "r4", "r3", "r2"]);
  });

  it("on the first check saves the marker for the location and returns no alert", async () => {
    useRows([row({ metadata: { locationName: LOCATION } })]);
    fetchReviewsMock.mockResolvedValue([review("a", "2026-11-05T00:00:00Z")]);

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.alerts).toEqual([]);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toEqual({
      locationName: LOCATION,
      reviewsSeenThrough: "2026-11-05T00:00:00Z",
      reviewsSeenFor: LOCATION,
      reviewsSeen: { [LOCATION]: "2026-11-05T00:00:00Z" },
      reviewsCheckedAt: NOW.toISOString(),
    });
  });

  // An owner who first picked a quiet listing and then the real one must not
  // get the real one's history emailed as new.
  it("after a switch of location emails nothing on the next check, and records the new location", async () => {
    useRows([
      row({
        metadata: {
          locationName: OTHER_LOCATION,
          locationTitle: "Real Shop",
          reviewsSeenThrough: "2026-01-01T00:00:00Z",
          reviewsSeenFor: LOCATION,
        },
      }),
    ]);
    fetchReviewsMock.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => review(`h${i}`, `2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`)),
    );

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.alerts).toEqual([]);
    expect(fetchReviewsMock).toHaveBeenCalledWith("gbp-access", OTHER_LOCATION, { newestFirst: true });
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toMatchObject({
      locationName: OTHER_LOCATION,
      reviewsSeenThrough: "2026-10-28T00:00:00Z",
      reviewsSeenFor: OTHER_LOCATION,
    });
  });

  it("treats a marker with no location recorded as a first check", async () => {
    useRows([row({ metadata: { locationName: LOCATION, reviewsSeenThrough: "2026-01-01T00:00:00Z" } })]);
    fetchReviewsMock.mockResolvedValue([review("a", "2026-11-05T00:00:00Z")]);

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.alerts).toEqual([]);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toMatchObject({
      reviewsSeenThrough: "2026-11-05T00:00:00Z",
      reviewsSeenFor: LOCATION,
    });
  });

  it("with nothing new only stamps the check time", async () => {
    useRows([row()]);
    fetchReviewsMock.mockResolvedValue([review("old", "2026-11-08T00:00:00Z")]);

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.alerts).toEqual([]);
    expect(fetchReviewsMock).toHaveBeenCalledTimes(1);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata.reviewsCheckedAt).toBe(NOW.toISOString());
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata.reviewsSeenThrough).toBe("2026-11-09T10:00:00Z");
  });

  // R72 RD item 1: a connection with no saved location is still checked (its
  // watched locations, from the listing); with the listing down here, it reads
  // no reviews and writes nothing.
  it("skips a connection that needs reconnecting and one that is gone; one that errors fails; the rest continue", async () => {
    useRows([
      row({ id: "flagged", needsReconnect: true }),
      row({ id: "no-location", metadata: { locationTitle: "x" } }),
      row({ id: "broken" }),
      row({ id: "good" }),
    ]);
    fetchReviewsMock
      .mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "GBP_REVIEWS_FETCH_FAILED" }))
      .mockResolvedValueOnce([review("new", "2026-11-10T08:00:00Z")]);

    const result = await checkReviewConnections(["flagged", "no-location", "missing", "broken", "good"], NOW);

    expect(fetchReviewsMock).toHaveBeenCalledTimes(2);
    expect(listMock.mock.calls.map((call) => call[0].id)).toEqual(["no-location", "broken", "good"]);
    expect(result.alerts.map((a) => a.connectionId)).toEqual(["good"]);
    expect(result).toMatchObject({ checked: 3, skipped: 2, failed: 1, left: 0 });
    expect(loggerMock.warn).toHaveBeenCalled();
    // The failed one is stamped, so it goes to the back of tomorrow's queue.
    expect(db.connectionUpdate).toHaveBeenCalledTimes(1);
    expect(db.connectionUpdate.mock.calls[0][0].where).toEqual({ id: "broken" });
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata.reviewsSeenThrough).toBe("2026-11-09T10:00:00Z");
  });

  it("refreshes an expired token through the shared refresh path first", async () => {
    const expired = row({ expiresAt: new Date(NOW.getTime() - HOUR) });
    useRows([expired]);
    refreshMock.mockResolvedValue({ ...expired, accessToken: "gbp-access-2" });

    await checkReviewConnections(["conn-1"], NOW);

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewsMock.mock.calls[0][0]).toBe("gbp-access-2");
  });

  it("skips a connection whose token refresh fails, and carries on", async () => {
    useRows([row({ id: "dead", expiresAt: new Date(NOW.getTime() - HOUR) }), row({ id: "good" })]);
    refreshMock.mockRejectedValue(Object.assign(new Error("invalid_grant"), { code: "RECONNECT_REQUIRED" }));

    const result = await checkReviewConnections(["dead", "good"], NOW);

    expect(fetchReviewsMock).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(1);
  });

  it(`starts no new connection after ${REVIEW_CHECK_BUDGET_MS / 1000} seconds; the rest wait for tomorrow`, async () => {
    expect(REVIEW_CHECK_BUDGET_MS).toBe(120_000);
    useRows([row({ id: "a" }), row({ id: "b" }), row({ id: "c" })]);
    // The clock jumps past the budget after the first connection.
    const times = [0, 0, REVIEW_CHECK_BUDGET_MS + 1];
    const clock = () => times.shift() ?? REVIEW_CHECK_BUDGET_MS + 1;

    const result = await checkReviewConnections(["a", "b", "c"], NOW, clock);

    expect(fetchReviewsMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ checked: 1, left: 2 });
  });
});

// R118-S 2: one after another, at 1.5 to 3 s a listing, the 120 s budget
// covered only ~40 to 80 listings; the rest heard of their reviews a day late.
describe("checkReviewConnections at 90 and 150 listings", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout"] });
  });

  /** Each listing's review read takes `ms`; returns the most read at once and the start order. */
  function slowListings(count: number, ms: number) {
    const ids = Array.from({ length: count }, (_, index) => `conn-${String(index).padStart(3, "0")}`);
    db.connectionFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => row({ id: where.id }));
    const seen = { inFlight: 0, most: 0, started: [] as string[] };
    listMock.mockImplementation(async (connection: { id: string }) => {
      seen.started.push(connection.id);
      return { ok: false, kind: "tryLater", failure: new Error("Google down") };
    });
    fetchReviewsMock.mockImplementation(async () => {
      seen.inFlight++;
      seen.most = Math.max(seen.most, seen.inFlight);
      await new Promise((resolve) => setTimeout(resolve, ms));
      seen.inFlight--;
      return [];
    });
    return { ids, seen };
  }

  it.each([
    [90, 3_000],
    [150, 3_000],
  ])("checks all %i listings at %i ms each inside the budget, 4 at a time, oldest-checked first", async (count, ms) => {
    expect(REVIEW_CHECK_PARALLEL).toBe(4);
    const { ids, seen } = slowListings(count, ms);

    const pending = checkReviewConnections(ids, NOW, () => Date.now());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ checked: count, left: 0, failed: 0 });
    expect(fetchReviewsMock).toHaveBeenCalledTimes(count);
    expect(seen.most).toBe(REVIEW_CHECK_PARALLEL);
    // Started in the collect step's order: the oldest-checked first.
    expect(seen.started).toEqual(ids);
    expect(Date.now() - NOW.getTime()).toBeLessThanOrEqual(REVIEW_CHECK_BUDGET_MS);
  });

  it("past the budget starts no new listing and counts the rest as left, in order", async () => {
    // 200 at 3 s: 4 at a time reach 41 rounds (164 listings) by 120 s.
    const { ids, seen } = slowListings(200, 3_000);

    const pending = checkReviewConnections(ids, NOW, () => Date.now());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.checked + result.left).toBe(200);
    expect(result.left).toBeGreaterThan(0);
    expect(seen.started).toEqual(ids.slice(0, result.checked));
    expect(loggerMock.info).toHaveBeenCalledWith(
      "[reviews] Review check time budget reached; the rest are checked tomorrow",
      { left: result.left },
    );
  });

  // R118-S fix round 1: a database error reading one connection failed the
  // whole check while the other workers kept going.
  it("one connection's read failing is logged and counted; the rest are checked and the step goes on", async () => {
    const ids = ["a", "broken", "c", "d", "e"];
    db.connectionFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
      if (where.id === "broken") throw Object.assign(new Error("db"), { code: "P1001" });
      return row({ id: where.id });
    });

    const pending = checkReviewConnections(ids, NOW, () => Date.now());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ checked: 4, failed: 1, skipped: 0, left: 0 });
    expect(fetchReviewsMock).toHaveBeenCalledTimes(4);
    expect(loggerMock.warn).toHaveBeenCalledWith("[reviews] Review check failed for a Google connection; carrying on", {
      connectionId: "broken",
      error: "Error",
      code: "P1001",
    });
  });

  it("returns the alerts in the order of the connections, whichever finished first", async () => {
    const ids = ["slow", "fast"];
    useRows(ids.map((id) => row({ id })));
    fetchReviewsMock.mockImplementation(async (token: string) => {
      void token;
      return [review("new", "2026-11-10T08:00:00Z")];
    });
    db.connectionFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
      if (where.id === "slow") await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { ...row({ id: where.id }) };
    });

    const pending = checkReviewConnections(ids, NOW, () => Date.now());
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.alerts.map((a) => a.connectionId)).toEqual(["slow", "fast"]);
  });
});

function alert(over: Partial<ReviewAlert> = {}): ReviewAlert {
  return {
    connectionId: "conn-1",
    workspaceId: "ws-1",
    locationName: LOCATION,
    seenThrough: "2026-11-10T08:00:00Z",
    count: 1,
    reviewIds: ["new"],
    ...over,
  };
}

function owners(...ids: string[]) {
  return ids.map((id) => ({ userId: id, user: { email: `${id}@example.com` } }));
}

/** The send step's second read of the listing: the review the alert names. */
function serveReviews() {
  fetchReviewsMock.mockResolvedValue([
    review("new", "2026-11-10T08:00:00Z", { comment: "Loved the lesson", reviewer: { displayName: "Dana", isAnonymous: false } }),
    review("old", "2026-11-08T00:00:00Z"),
  ]);
}

async function sendWithTimers(alerts: ReviewAlert[], clock?: () => number) {
  vi.useFakeTimers({ now: NOW });
  const pending = sendReviewAlerts(alerts, NOW, clock);
  await vi.runAllTimersAsync();
  return pending;
}

const rateLimited = () => new RetryAfterError("Resend rate limited the send", 2_000);
const serverError = () => new EmailRetryableError("Resend send failed (status 500)");

describe("sendReviewAlerts", () => {
  beforeEach(() => {
    useRows([row()]);
    serveReviews();
  });

  // R72 RD item 2: the key names the recipient, the location and the day, not
  // the connection, so one Google login in several workspaces can't send twice.
  it("emails each owner who kept the preference on, with the key reviews/<user>/<location>/<UTC day>", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const result = await sendWithTimers([alert()]);

    expect(db.memberFindMany.mock.calls[0][0]).toEqual({
      where: { workspaceId: "ws-1", role: "owner", user: { notifyNewReviews: true } },
      select: { userId: true, user: { select: { email: true } } },
      orderBy: { userId: "asc" },
    });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const [params, options] = sendEmailMock.mock.calls[0];
    expect(params.to).toBe("user-1@example.com");
    expect(params.subject).toBe("1 new Google review for Surf Co");
    expect(options).toEqual({ idempotencyKey: `reviews/user-1/${LOCATION}/2026-11-10`, throwOnRetryable: true });
    expect(result).toEqual({ sent: 1, failed: 0, left: 0 });
  });

  it("reads the listing again and quotes only the reviews the alert names", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    await sendWithTimers([alert()]);

    expect(fetchReviewsMock).toHaveBeenCalledWith("gbp-access", LOCATION, { newestFirst: true, timeoutMs: 10_000 });
    const { html } = sendEmailMock.mock.calls[0][0];
    expect(html).toContain("Loved the lesson");
    expect(html).toContain("Dana");
    expect(html).not.toContain("Comment old");
  });

  it("says and m more for the new reviews beyond the ids it was given", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    await sendWithTimers([alert({ count: 14 })]);

    const { subject, html } = sendEmailMock.mock.calls[0][0];
    expect(subject).toBe("14 new Google reviews for Surf Co");
    expect(html).toContain("and 13 more");
  });

  it("when the second read fails, sends the count and the link, and still moves the marker", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));
    fetchReviewsMock.mockReset();
    fetchReviewsMock.mockRejectedValue(new Error("Google down"));

    const result = await sendWithTimers([alert({ count: 3 })]);

    const { subject, html } = sendEmailMock.mock.calls[0][0];
    expect(subject).toBe("3 new Google reviews for Surf Co");
    expect(html).toContain("3 new Google reviews for Surf Co. Open Reviews to read them.");
    expect(html).not.toContain("<li>");
    expect(result.sent).toBe(1);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toMatchObject({
      reviewsSeenThrough: "2026-11-10T08:00:00Z",
      reviewsSeenFor: LOCATION,
    });
  });

  it("refreshes an expired token before the second read", async () => {
    const expired = row({ expiresAt: new Date(NOW.getTime() - HOUR) });
    useRows([expired]);
    refreshMock.mockResolvedValue({ ...expired, accessToken: "gbp-access-2" });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    await sendWithTimers([alert()]);

    expect(fetchReviewsMock.mock.calls[0][0]).toBe("gbp-access-2");
  });

  // R23 client-journey L1: the send step runs after the check, so a token that
  // was fine at collect time can be in its last minutes by now.
  it("refreshes before the second read a token that expires during the run", async () => {
    const expiring = row({ expiresAt: new Date(NOW.getTime() + 10 * 60_000) });
    useRows([expiring]);
    refreshMock.mockResolvedValue({ ...expiring, accessToken: "gbp-access-2" });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    vi.useFakeTimers({ now: new Date(NOW.getTime() + 7 * 60_000) });
    const pending = sendReviewAlerts([alert()], NOW);
    await vi.runAllTimersAsync();
    await pending;

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewsMock.mock.calls[0][0]).toBe("gbp-access-2");
    expect(sendEmailMock.mock.calls[0][0].html).toContain("Loved the lesson");
  });

  it(`reads no listing again once ${REVIEW_ALERT_FETCH_BUDGET_MS / 1000} seconds have passed; the email goes without excerpts`, async () => {
    useRows([row({ id: "a" }), row({ id: "b" })]);
    db.memberFindMany.mockResolvedValue(owners("user-1"));
    const times = [0, 0, REVIEW_ALERT_FETCH_BUDGET_MS + 1];
    const clock = () => times.shift() ?? REVIEW_ALERT_FETCH_BUDGET_MS + 1;

    await sendWithTimers([alert({ connectionId: "a" }), alert({ connectionId: "b", locationName: OTHER_LOCATION })], clock);

    expect(fetchReviewsMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[1][0].html).toContain("Open Reviews to read it.");
  });

  it("saves the marker after the emails were attempted", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));
    const order: string[] = [];
    sendEmailMock.mockImplementation(async () => void order.push("send"));
    db.connectionUpdate.mockImplementation(async () => void order.push("save"));

    await sendWithTimers([alert()]);

    expect(order).toEqual(["send", "save"]);
    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toMatchObject({
      reviewsSeenThrough: "2026-11-10T08:00:00Z",
      reviewsSeenFor: LOCATION,
      reviewsCheckedAt: NOW.toISOString(),
    });
  });

  it("still saves the marker when no owner wants the email, and reads nothing from Google", async () => {
    db.memberFindMany.mockResolvedValue([]);

    await sendWithTimers([alert()]);

    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(fetchReviewsMock).not.toHaveBeenCalled();
    expect(db.connectionUpdate).toHaveBeenCalledTimes(1);
  });

  it("makes no request at all with nothing to send", async () => {
    await expect(sendWithTimers([])).resolves.toEqual({ sent: 0, failed: 0, left: 0 });
    expect(fetchReviewsMock).not.toHaveBeenCalled();
    expect(db.memberFindMany).not.toHaveBeenCalled();
  });

  it("sends nothing for a location neither saved nor watched since the check", async () => {
    useRows([row({ metadata: { locationName: OTHER_LOCATION, watchedLocations: [OTHER_LOCATION] } })]);
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    await sendWithTimers([alert()]);

    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(db.connectionUpdate).not.toHaveBeenCalled();
  });

  it("retries a retryable failure once with the same key, and counts it sent", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));
    sendEmailMock.mockRejectedValueOnce(rateLimited());

    const result = await sendWithTimers([alert()]);

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls[1][1]).toEqual(sendEmailMock.mock.calls[0][1]);
    expect(result).toEqual({ sent: 1, failed: 0, left: 0 });
  });

  it("logs a send that fails after its retry, carries on, and still moves the marker", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1", "user-2"));
    sendEmailMock.mockRejectedValueOnce(serverError()).mockRejectedValueOnce(serverError());

    const result = await sendWithTimers([alert()]);

    expect(sendEmailMock.mock.calls.map(([params]) => params.to)).toEqual([
      "user-1@example.com",
      "user-1@example.com",
      "user-2@example.com",
    ]);
    expect(result).toEqual({ sent: 1, failed: 1, left: 0 });
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(db.connectionUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not retry an error that is not retryable", async () => {
    db.memberFindMany.mockResolvedValue(owners("user-1"));
    sendEmailMock.mockRejectedValueOnce(new Error("boom"));

    const result = await sendWithTimers([alert()]);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ sent: 0, failed: 1, left: 0 });
  });

  it("keeps going to the next connection when one connection's owners cannot be read", async () => {
    useRows([row({ id: "a" }), row({ id: "b", workspaceId: "ws-2" })]);
    db.memberFindMany.mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce(owners("user-2"));

    const result = await sendWithTimers([alert({ connectionId: "a" }), alert({ connectionId: "b", workspaceId: "ws-2" })]);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(result.sent).toBe(1);
  });

  it(`sends at most ${REVIEW_ALERT_MAX_EMAILS_PER_RUN} emails a run; a connection left over keeps its marker for tomorrow`, async () => {
    expect(REVIEW_ALERT_MAX_EMAILS_PER_RUN).toBe(40);
    const ids = Array.from({ length: REVIEW_ALERT_MAX_EMAILS_PER_RUN + 3 }, (_, i) => `c-${i}`);
    useRows(ids.map((id) => row({ id })));
    db.memberFindMany.mockImplementation(async () => owners("user-1"));

    const result = await sendWithTimers(
      ids.map((id, i) => alert({ connectionId: id, locationName: `accounts/1/locations/${1000 + i}` })),
    );

    expect(sendEmailMock).toHaveBeenCalledTimes(REVIEW_ALERT_MAX_EMAILS_PER_RUN);
    expect(db.connectionUpdate).toHaveBeenCalledTimes(REVIEW_ALERT_MAX_EMAILS_PER_RUN);
    expect(result).toEqual({ sent: REVIEW_ALERT_MAX_EMAILS_PER_RUN, failed: 0, left: 3 });
  });

  it("links the email to the Reviews page, opened on the location", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://app.example");
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    await sendWithTimers([alert()]);

    expect(sendEmailMock.mock.calls[0][0].html).toContain(
      `href="https://app.example/go?w=${alert().workspaceId}&amp;to=${encodeURIComponent(`/reviews?location=${encodeURIComponent(LOCATION)}`)}"`,
    );
  });
});

// R25 lead review: one rule on every Google call. A 401 in the daily review
// check flags the row from the row already loaded (the next connection-notices
// run emails the owners once); a 5xx flags nothing.
describe("checkReviewConnections and a token Google refuses", () => {
  beforeEach(() => {
    // The token check reads the clock: it stands at the run's NOW.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    flagRejectedTokenMock.mockReset();
    flagRejectedTokenMock.mockResolvedValue("flagged");
  });
  afterEach(() => vi.useRealTimers());

  it("a 401 flags the row with the tokens the check sent, adding no read", async () => {
    useRows([row()]);
    fetchReviewsMock.mockRejectedValue(Object.assign(new Error("Failed (status 401)"), { status: 401 }));

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.failed).toBe(1);
    expect(flagRejectedTokenMock).toHaveBeenCalledWith(
      { id: "conn-1", accessToken: "gbp-access", refreshToken: "gbp-refresh" },
      "GOOGLE_API_TOKEN_REJECTED",
    );
    // The load and the failure's marker stamp, as for any failure: no read added for the flag.
    expect(db.connectionFindUnique).toHaveBeenCalledTimes(2);
  });

  // R27 platform-clients L1: the early refresh failed, and the token ran out
  // while the check was on its way. Refreshed once and read once more; nothing flagged.
  it("a 401 on a token that ran out on the way refreshes once, reads again, and flags nothing", async () => {
    const expiresAt = new Date(NOW.getTime() + 60_000);
    const expiring = row({ expiresAt });
    useRows([expiring]);
    refreshMock
      .mockRejectedValueOnce(Object.assign(new Error("down"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 }))
      .mockResolvedValueOnce({ ...expiring, accessToken: "gbp-access-2", expiresAt: new Date(NOW.getTime() + HOUR) });
    fetchReviewsMock
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date(expiresAt.getTime() + 1_000));
        throw Object.assign(new Error("Failed (status 401)"), { status: 401 });
      })
      .mockResolvedValueOnce([]);

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(refreshMock).toHaveBeenCalledTimes(2);
    expect(fetchReviewsMock.mock.calls.map((call) => call[0])).toEqual(["gbp-access", "gbp-access-2"]);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
  });

  it("a second 401, on the refreshed token, flags the row with the new tokens", async () => {
    const expiresAt = new Date(NOW.getTime() + 60_000);
    const expiring = row({ expiresAt });
    useRows([expiring]);
    refreshMock
      .mockRejectedValueOnce(Object.assign(new Error("down"), { code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 }))
      .mockResolvedValueOnce({ ...expiring, accessToken: "gbp-access-2", expiresAt: new Date(NOW.getTime() + HOUR) });
    fetchReviewsMock
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date(expiresAt.getTime() + 1_000));
        throw Object.assign(new Error("Failed (status 401)"), { status: 401 });
      })
      .mockRejectedValueOnce(Object.assign(new Error("Failed (status 401)"), { status: 401 }));

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(result.failed).toBe(1);
    expect(flagRejectedTokenMock).toHaveBeenCalledWith(
      { id: "conn-1", accessToken: "gbp-access-2", refreshToken: "gbp-refresh" },
      "GOOGLE_API_TOKEN_REJECTED",
    );
  });

  it("a 5xx flags nothing, with the same reads", async () => {
    useRows([row()]);
    fetchReviewsMock.mockRejectedValue(Object.assign(new Error("Failed (status 503)"), { status: 503 }));

    await checkReviewConnections(["conn-1"], NOW);

    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    expect(db.connectionFindUnique).toHaveBeenCalledTimes(2);
  });
});

// F2 (1 Dec): the email covers every location the owner watches, as the
// dashboard's count does (#319), not only the saved one: six reviews at a
// second location went unnoticed for 11 days.
describe("every watched location", () => {
  const L = (i: number) => `accounts/1/locations/${i}`;
  const SEEN = "2026-11-09T10:00:00Z";

  function listing(...names: string[]) {
    return {
      ok: true,
      locations: names.map((name) => ({
        resourceName: name,
        title: `Shop ${name.split("/").pop()}`,
        storeCode: null,
        address: null,
        accountName: null,
      })),
      complete: true,
      unread: { access: false, failed: false },
      refusedOnly: false,
      skippedFailure: null,
    };
  }

  function reviewsAt(byLocation: Record<string, GoogleReview[]>) {
    fetchReviewsMock.mockImplementation(async (_token: string, name: string) => byLocation[name] ?? []);
  }

  /** Rows that the guarded write really changes, so each write sees the one before. */
  function useLiveRows(rows: Row[]) {
    useRows(rows);
    db.connectionUpdate.mockImplementation(
      async ({ where, data }: { where: { id: string }; data: { metadata: Record<string, unknown> } }) => {
        const found = rows.find((r) => r.id === where.id);
        if (found) found.metadata = data.metadata;
        return {};
      },
    );
  }

  const fetched = () => fetchReviewsMock.mock.calls.map((call) => call[1]);

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });

  it("with no watch list checks every listed location, at most 10, the saved one first", async () => {
    const names = Array.from({ length: 12 }, (_, i) => L(i));
    useLiveRows([row({ metadata: { locationName: L(11) } })]);
    listMock.mockResolvedValue(listing(...names));

    await checkReviewConnections(["conn-1"], NOW);

    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fetched()).toEqual([L(11), L(0), L(1), L(2), L(3), L(4), L(5), L(6), L(7), L(8)]);
  });

  it("with a narrowed list checks only those locations", async () => {
    useLiveRows([row({ metadata: { locationName: L(0), watchedLocations: [L(3), L(1)] } })]);
    listMock.mockResolvedValue(listing(L(0), L(1), L(2), L(3), L(4)));

    await checkReviewConnections(["conn-1"], NOW);

    expect(fetched()).toEqual([L(1), L(3)]);
  });

  it.each([
    ["answers with a failure", () => listMock.mockResolvedValue({ ok: false, kind: "tryLater", failure: new Error("down") })],
    ["throws", () => listMock.mockRejectedValue(Object.assign(new Error("boom"), { status: 503 }))],
  ])("when the listing %s, checks the saved location only, as before", async (_label, fail) => {
    useLiveRows([row({ metadata: { locationName: L(0), reviewsSeenThrough: SEEN, reviewsSeenFor: L(0) } })]);
    fail();
    reviewsAt({ [L(0)]: [review("new", "2026-11-10T08:00:00Z")] });

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(fetched()).toEqual([L(0)]);
    expect(result.alerts.map((a) => [a.locationName, a.count])).toEqual([[L(0), 1]]);
    expect(result.failed).toBe(0);
  });

  // A listing that could not read every account may miss the saved location;
  // the saved location's email must not stop for that.
  it("when a partial listing does not name the saved location, still checks it, first", async () => {
    useLiveRows([row({ metadata: { locationName: L(9) } })]);
    listMock.mockResolvedValue({ ...listing(L(0), L(1)), complete: false, unread: { access: false, failed: true } });

    await checkReviewConnections(["conn-1"], NOW);

    expect(fetched()).toEqual([L(9), L(0), L(1)]);
  });

  // Fix round 1, item 1: after a reconnect with another Google account the
  // stored list names none of the listed locations, which reads as all.
  it("a stored list the listing shares nothing with marks all locations on day 1 and emails a new review on day 2", async () => {
    const rows = [
      row({
        expiresAt: new Date(NOW.getTime() + 48 * HOUR),
        metadata: { locationName: L(0), watchedLocations: ["accounts/9/locations/1", "accounts/9/locations/2"] },
      }),
    ];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1), L(2), L(3)));
    reviewsAt({ [L(2)]: [review("old", "2026-11-05T00:00:00Z")] });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const day1 = await checkReviewConnections(["conn-1"], NOW);
    expect(day1.alerts).toEqual([]);
    expect(Object.keys(rows[0].metadata?.reviewsSeen as object).sort()).toEqual([L(0), L(1), L(2), L(3)]);

    const day2 = new Date(NOW.getTime() + 24 * HOUR);
    vi.setSystemTime(day2);
    reviewsAt({ [L(2)]: [review("new", "2026-11-11T08:00:00Z"), review("old", "2026-11-05T00:00:00Z")] });
    const checked = await checkReviewConnections(["conn-1"], day2);
    expect(checked.alerts.map((a) => [a.locationName, a.count])).toEqual([[L(2), 1]]);
    vi.useRealTimers();
    const sent = await sendWithTimers(checked.alerts);

    expect(sent.sent).toBe(1);
    expect((rows[0].metadata?.reviewsSeen as Record<string, string>)[L(2)]).toBe("2026-11-11T08:00:00Z");
  });

  it("a list changed after the check but still naming the location sends and marks it", async () => {
    const rows = [row({ metadata: { locationName: L(0), watchedLocations: [L(0), L(1)], reviewsSeen: { [L(0)]: SEEN, [L(1)]: SEEN } } })];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1), L(2)));
    reviewsAt({ [L(1)]: [review("new", "2026-11-10T08:00:00Z")] });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const { alerts } = await checkReviewConnections(["conn-1"], NOW);
    rows[0].metadata = { ...rows[0].metadata, watchedLocations: [L(1), L(2)] };
    vi.useRealTimers();
    await sendWithTimers(alerts);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect((rows[0].metadata?.reviewsSeen as Record<string, string>)[L(1)]).toBe("2026-11-10T08:00:00Z");
  });

  // Item 2: the fallback and the partial listing respect the watch list.
  it("when the listing fails and the saved location isn't watched, checks nothing and writes nothing", async () => {
    useLiveRows([row({ metadata: { locationName: L(0), watchedLocations: [L(1)] } })]);
    listMock.mockResolvedValue({ ok: false, kind: "tryLater", failure: new Error("down") });

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(fetchReviewsMock).not.toHaveBeenCalled();
    expect(db.connectionUpdate).not.toHaveBeenCalled();
    expect(result.alerts).toEqual([]);
  });

  it.each([
    ["watched", [L(9), L(0)], [L(9), L(0)]],
    ["not watched", [L(0)], [L(0)]],
  ])("a partial listing without the saved location adds it only when %s", async (_label, watchedLocations, expected) => {
    useLiveRows([row({ metadata: { locationName: L(9), watchedLocations } })]);
    listMock.mockResolvedValue({ ...listing(L(0), L(1)), complete: false, unread: { access: false, failed: true } });

    await checkReviewConnections(["conn-1"], NOW);

    expect(fetched()).toEqual(expected);
  });

  // Item 3: one read-then-write per connection in the check step.
  it("the check step writes once per connection, with every checked location's marker", async () => {
    const rows = [row({ metadata: { locationName: L(0) } })];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1), L(2), L(3)));

    await checkReviewConnections(["conn-1"], NOW);

    expect(db.connectionUpdate).toHaveBeenCalledTimes(1);
    expect(Object.keys(db.connectionUpdate.mock.calls[0][0].data.metadata.reviewsSeen).sort()).toEqual([L(0), L(1), L(2), L(3)]);
  });

  it("a Settings save made while the check reads Google survives the check's write", async () => {
    const rows = [row({ metadata: { locationName: L(0) } })];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1)));
    fetchReviewsMock.mockImplementation(async () => {
      rows[0].metadata = { ...rows[0].metadata, locationName: L(1), watchedLocations: [L(0), L(1)], locationTitle: "Renamed" };
      return [];
    });

    await checkReviewConnections(["conn-1"], NOW);

    expect(rows[0].metadata).toMatchObject({ locationName: L(1), watchedLocations: [L(0), L(1)], locationTitle: "Renamed" });
    expect(Object.keys(rows[0].metadata?.reviewsSeen as object).sort()).toEqual([L(0), L(1)]);
  });

  // Item 4: the listing is bounded by the check's time budget.
  it("lists with a deadline at the end of the time budget; a listing cut by it checks the saved location only", async () => {
    useLiveRows([row({ metadata: { locationName: L(0) } })]);
    listMock.mockRejectedValue(Object.assign(new Error("deadline"), { code: "GBP_LISTING_DEADLINE" }));
    const clock = () => 5_000;

    await checkReviewConnections(["conn-1"], NOW, clock);

    expect(listMock.mock.calls[0][2]).toEqual({ deadline: 5_000 + REVIEW_CHECK_BUDGET_MS, now: clock });
    expect(fetched()).toEqual([L(0)]);
  });

  it("a location with no marker yet gets one on its first check, and nobody is emailed about its old reviews", async () => {
    const rows = [row({ metadata: { locationName: L(0), reviewsSeen: { [L(0)]: SEEN } } })];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1)));
    reviewsAt({ [L(1)]: [review("a", "2026-11-05T00:00:00Z"), review("b", "2026-11-10T08:00:00Z")] });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const result = await checkReviewConnections(["conn-1"], NOW);
    vi.useRealTimers();
    await sendWithTimers(result.alerts);

    expect(result.alerts).toEqual([]);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rows[0].metadata?.reviewsSeen).toEqual({ [L(0)]: SEEN, [L(1)]: "2026-11-10T08:00:00Z" });
  });

  it("new reviews at 2 locations send 2 emails, with distinct keys, each titled and linked to its location", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://app.example");
    useLiveRows([
      row({
        metadata: {
          locationName: L(0),
          locationTitle: "Saved Title",
          reviewsSeenThrough: SEEN,
          reviewsSeenFor: L(0),
          reviewsSeen: { [L(0)]: SEEN, [L(1)]: SEEN },
        },
      }),
    ]);
    listMock.mockResolvedValue(listing(L(0), L(1)));
    reviewsAt({
      [L(0)]: [review("n0", "2026-11-10T08:00:00Z")],
      [L(1)]: [review("n1", "2026-11-10T09:00:00Z"), review("n2", "2026-11-10T07:00:00Z")],
    });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const { alerts } = await checkReviewConnections(["conn-1"], NOW);
    vi.useRealTimers();
    const sent = await sendWithTimers(alerts);

    expect(sent).toEqual({ sent: 2, failed: 0, left: 0 });
    const keys = sendEmailMock.mock.calls.map((call) => call[1].idempotencyKey);
    expect(keys).toEqual([`reviews/user-1/${L(0)}/2026-11-10`, `reviews/user-1/${L(1)}/2026-11-10`]);
    const [first, second] = sendEmailMock.mock.calls.map((call) => call[0]);
    expect(first.subject).toBe("1 new Google review for Shop 0");
    expect(second.subject).toBe("2 new Google reviews for Shop 1");
    expect(first.html).toContain(encodeURIComponent(`/reviews?location=${encodeURIComponent(L(0))}`));
    expect(second.html).toContain(encodeURIComponent(`/reviews?location=${encodeURIComponent(L(1))}`));
  });

  it.each([
    ["only the legacy marker", { reviewsSeenThrough: SEEN, reviewsSeenFor: L(0) }],
    // The previous code ran in between during the release and moved only the legacy pair.
    ["an older per-location marker", { reviewsSeenThrough: SEEN, reviewsSeenFor: L(0), reviewsSeen: { [L(0)]: "2026-11-01T00:00:00Z" } }],
  ])("the saved location with %s emails nothing about reviews it already saw", async (_label, markers) => {
    useLiveRows([row({ metadata: { locationName: L(0), ...markers } })]);
    listMock.mockResolvedValue(listing(L(0)));
    reviewsAt({
      [L(0)]: [
        review("seen1", "2026-11-08T00:00:00Z"),
        review("seen2", "2026-11-09T09:00:00Z"),
        review("new", "2026-11-10T08:00:00Z"),
      ],
    });

    const { alerts } = await checkReviewConnections(["conn-1"], NOW);

    expect(alerts.map((a) => [a.locationName, a.count, a.reviewIds])).toEqual([[L(0), 1, ["new"]]]);
  });

  it("a marker write keeps the saved location, the watch list, the title and other locations' markers", async () => {
    const metadata = {
      locationName: L(0),
      locationTitle: "Surf Co",
      watchedLocations: [L(0), L(1)],
      reviewsSeenThrough: SEEN,
      reviewsSeenFor: L(0),
      reviewsSeen: { [L(0)]: SEEN },
    };
    db.connectionFindUnique.mockResolvedValue({ metadata });

    await saveReviewMarkerIfUnchanged("conn-1", L(1), { seenThrough: "2026-11-10T08:00:00Z", checkedAt: NOW });

    expect(db.connectionUpdate.mock.calls[0][0].data.metadata).toEqual({
      ...metadata,
      reviewsSeen: { [L(0)]: SEEN, [L(1)]: "2026-11-10T08:00:00Z" },
      reviewsCheckedAt: NOW.toISOString(),
    });
  });

  it("a location taken off the watch list between the check and the send is not emailed, and its marker is not written", async () => {
    const rows = [
      row({ metadata: { locationName: L(0), watchedLocations: [L(0), L(1)], reviewsSeen: { [L(0)]: SEEN, [L(1)]: SEEN } } }),
    ];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1)));
    reviewsAt({ [L(1)]: [review("new", "2026-11-10T08:00:00Z")] });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const { alerts } = await checkReviewConnections(["conn-1"], NOW);
    expect(alerts.map((a) => a.locationName)).toEqual([L(1)]);
    rows[0].metadata = { ...rows[0].metadata, watchedLocations: [L(0)] };
    db.connectionUpdate.mockClear();
    vi.useRealTimers();
    await sendWithTimers(alerts);

    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(db.connectionUpdate).not.toHaveBeenCalled();
  });

  it(`the ${REVIEW_ALERT_MAX_EMAILS_PER_RUN}-email cap counts across locations; the rest keep their markers for tomorrow`, async () => {
    const rows = [row({ metadata: { locationName: L(0) } })];
    useLiveRows(rows);
    db.memberFindMany.mockImplementation(async () => owners("user-1"));
    const alerts = Array.from({ length: REVIEW_ALERT_MAX_EMAILS_PER_RUN + 3 }, (_, i) =>
      alert({ locationName: L(i), title: `Shop ${i}` }),
    );

    const result = await sendWithTimers(alerts);

    expect(result).toEqual({ sent: REVIEW_ALERT_MAX_EMAILS_PER_RUN, failed: 0, left: 3 });
    const seen = rows[0].metadata?.reviewsSeen as Record<string, string>;
    expect(Object.keys(seen)).toHaveLength(REVIEW_ALERT_MAX_EMAILS_PER_RUN);
    for (const i of [40, 41, 42]) expect(seen[L(i)]).toBeUndefined();
  });

  // R72 RD item 1: no saved location still checks the watched locations;
  // only the saved-location fallback and the legacy marker pair are left out.
  it("with no saved location checks all 3 listed, marks them on day 1, and emails a new review on day 2", async () => {
    const rows = [row({ expiresAt: new Date(NOW.getTime() + 48 * HOUR), metadata: {} })];
    useLiveRows(rows);
    listMock.mockResolvedValue(listing(L(0), L(1), L(2)));
    reviewsAt({ [L(1)]: [review("old", "2026-11-05T00:00:00Z")] });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const day1 = await checkReviewConnections(["conn-1"], NOW);
    expect(fetched()).toEqual([L(0), L(1), L(2)]);
    expect(day1.alerts).toEqual([]);
    expect(day1).toMatchObject({ checked: 1, skipped: 0, failed: 0 });
    expect(Object.keys(rows[0].metadata?.reviewsSeen as object).sort()).toEqual([L(0), L(1), L(2)]);
    expect(rows[0].metadata).not.toHaveProperty("reviewsSeenThrough");
    expect(rows[0].metadata).not.toHaveProperty("reviewsSeenFor");

    const day2 = new Date(NOW.getTime() + 24 * HOUR);
    vi.setSystemTime(day2);
    reviewsAt({ [L(1)]: [review("new", "2026-11-11T08:00:00Z"), review("old", "2026-11-05T00:00:00Z")] });
    const checked = await checkReviewConnections(["conn-1"], day2);
    expect(checked.alerts.map((a) => [a.locationName, a.count])).toEqual([[L(1), 1]]);
    vi.useRealTimers();
    const sent = await sendWithTimers(checked.alerts);

    expect(sent.sent).toBe(1);
    expect(sendEmailMock.mock.calls[0][0].subject).toBe("1 new Google review for Shop 1");
    expect((rows[0].metadata?.reviewsSeen as Record<string, string>)[L(1)]).toBe("2026-11-11T08:00:00Z");
  });

  it("with no saved location and the listing down, checks nothing and writes nothing", async () => {
    useLiveRows([row({ metadata: {} })]);
    listMock.mockResolvedValue({ ok: false, kind: "tryLater", failure: new Error("down") });

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewsMock).not.toHaveBeenCalled();
    expect(db.connectionUpdate).not.toHaveBeenCalled();
    expect(result.alerts).toEqual([]);
  });

  it("with no saved location, a partial listing checks only the listed watched locations", async () => {
    useLiveRows([row({ metadata: {} })]);
    listMock.mockResolvedValue({ ...listing(L(0), L(1)), complete: false, unread: { access: false, failed: true } });

    await checkReviewConnections(["conn-1"], NOW);

    expect(fetched()).toEqual([L(0), L(1)]);
  });

  it("with no saved location, a connection that needs reconnecting is still skipped", async () => {
    useLiveRows([row({ needsReconnect: true, metadata: {} })]);
    listMock.mockResolvedValue(listing(L(0)));

    const result = await checkReviewConnections(["conn-1"], NOW);

    expect(listMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ checked: 0, skipped: 1 });
  });

  // R72 RD item 2: one Google login connected in three workspaces lists the
  // same locations three times; a new review there is one email per owner.
  describe("one Google login in several workspaces", () => {
    const LINK = (ws: string, name: string) =>
      `href="https://app.example/go?w=${ws}&amp;to=${encodeURIComponent(`/reviews?location=${encodeURIComponent(name)}`)}"`;

    function useThreeWorkspaces() {
      const rows = ["a", "b", "c"].map((k, i) =>
        row({
          id: `conn-${k}`,
          workspaceId: `ws-${k}`,
          expiresAt: new Date(NOW.getTime() + 48 * HOUR),
          metadata: { locationName: L(i), reviewsSeen: { [L(0)]: SEEN, [L(1)]: SEEN, [L(2)]: SEEN } },
        }),
      );
      useLiveRows(rows);
      listMock.mockResolvedValue(listing(L(0), L(1), L(2)));
      reviewsAt({ [L(1)]: [review("new", "2026-11-10T08:00:00Z")] });
      return rows;
    }

    it("one owner of all three gets 1 email, linked to the workspace whose saved location it is, and every copy's marker moves", async () => {
      vi.stubEnv("NEXTAUTH_URL", "https://app.example");
      const rows = useThreeWorkspaces();
      db.memberFindMany.mockResolvedValue(owners("user-1"));

      const { alerts } = await checkReviewConnections(["conn-a", "conn-b", "conn-c"], NOW);
      expect(alerts.map((a) => a.connectionId)).toEqual(["conn-a", "conn-b", "conn-c"]);
      const order: string[] = [];
      sendEmailMock.mockImplementation(async () => void order.push("send"));
      const update = db.connectionUpdate.getMockImplementation()!;
      db.connectionUpdate.mockImplementation(async (args) => {
        order.push("save");
        return update(args);
      });
      vi.useRealTimers();
      const sent = await sendWithTimers(alerts);

      expect(sent).toEqual({ sent: 1, failed: 0, left: 0 });
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(sendEmailMock.mock.calls[0][0].html).toContain(LINK("ws-b", L(1)));
      expect(sendEmailMock.mock.calls[0][1].idempotencyKey).toBe(`reviews/user-1/${L(1)}/2026-11-10`);
      expect(order).toEqual(["send", "save", "save", "save"]);
      for (const r of rows) expect((r.metadata?.reviewsSeen as Record<string, string>)[L(1)]).toBe("2026-11-10T08:00:00Z");
    });

    it("with no saved location matching, the first connection in order is used", async () => {
      vi.stubEnv("NEXTAUTH_URL", "https://app.example");
      useLiveRows(
        ["a", "b"].map((k) => row({ id: `conn-${k}`, workspaceId: `ws-${k}`, metadata: { locationName: L(7) } })),
      );
      db.memberFindMany.mockResolvedValue(owners("user-1"));

      await sendWithTimers([
        alert({ connectionId: "conn-a", workspaceId: "ws-a", locationName: L(1) }),
        alert({ connectionId: "conn-b", workspaceId: "ws-b", locationName: L(1) }),
      ]);

      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(sendEmailMock.mock.calls[0][0].html).toContain(LINK("ws-a", L(1)));
    });

    it("a different owner in each workspace: each owner gets one, linked to their own workspace", async () => {
      vi.stubEnv("NEXTAUTH_URL", "https://app.example");
      useThreeWorkspaces();
      db.memberFindMany.mockImplementation(async ({ where }: { where: { workspaceId: string } }) =>
        owners(`owner-${where.workspaceId}`),
      );

      const { alerts } = await checkReviewConnections(["conn-a", "conn-b", "conn-c"], NOW);
      vi.useRealTimers();
      const sent = await sendWithTimers(alerts);

      expect(sent).toEqual({ sent: 3, failed: 0, left: 0 });
      const calls = sendEmailMock.mock.calls.map(([params, options]) => [params.to, options.idempotencyKey]);
      expect(calls).toEqual([
        ["owner-ws-a@example.com", `reviews/owner-ws-a/${L(1)}/2026-11-10`],
        ["owner-ws-b@example.com", `reviews/owner-ws-b/${L(1)}/2026-11-10`],
        ["owner-ws-c@example.com", `reviews/owner-ws-c/${L(1)}/2026-11-10`],
      ]);
      for (const [index, ws] of ["ws-a", "ws-b", "ws-c"].entries()) {
        expect(sendEmailMock.mock.calls[index][0].html).toContain(LINK(ws, L(1)));
      }
    });

    it(`the ${REVIEW_ALERT_MAX_EMAILS_PER_RUN}-email cap counts only real sends, never the copies`, async () => {
      useLiveRows([
        ...["a", "b", "c"].map((k) => row({ id: `conn-${k}`, workspaceId: `ws-${k}`, metadata: { locationName: L(500) } })),
        row({ metadata: { locationName: L(0) } }),
      ]);
      db.memberFindMany.mockImplementation(async () => owners("user-1"));
      const copies = ["a", "b", "c"].map((k) =>
        alert({ connectionId: `conn-${k}`, workspaceId: `ws-${k}`, locationName: L(500) }),
      );
      const others = Array.from({ length: REVIEW_ALERT_MAX_EMAILS_PER_RUN - 1 }, (_, i) => alert({ locationName: L(i) }));

      const result = await sendWithTimers([...copies, ...others]);

      expect(result).toEqual({ sent: REVIEW_ALERT_MAX_EMAILS_PER_RUN, failed: 0, left: 0 });
    });
  });

  it("the check's output carries no review text and no email address", async () => {
    useLiveRows([row({ metadata: { locationName: L(0), reviewsSeen: { [L(0)]: SEEN, [L(1)]: SEEN } } })]);
    listMock.mockResolvedValue(listing(L(0), L(1)));
    const secret = { comment: "Secret words", reviewer: { displayName: "Private Person", isAnonymous: false } };
    reviewsAt({
      [L(0)]: [review("n0", "2026-11-10T08:00:00Z", secret)],
      [L(1)]: [review("n1", "2026-11-10T08:00:00Z", secret)],
    });
    db.memberFindMany.mockResolvedValue(owners("user-1"));

    const checked = await checkReviewConnections(["conn-1"], NOW);
    vi.useRealTimers();
    const sent = await sendWithTimers(checked.alerts);

    expect(checked.alerts).toHaveLength(2);
    for (const output of [JSON.stringify(checked), JSON.stringify(sent)]) {
      expect(output).not.toContain("Secret words");
      expect(output).not.toContain("Private Person");
      expect(output).not.toContain("@");
    }
  });
});
