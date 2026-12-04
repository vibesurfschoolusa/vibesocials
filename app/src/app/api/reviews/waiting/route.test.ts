import { beforeEach, describe, expect, it, vi } from "vitest";

// WA (30 Nov): the dashboard's "Needs you" counts the unanswered Google
// reviews at every location an owner watches. Google itself is stubbed out.
const { getWorkspaceContextMock, findFirstMock, fetchAllReviewsMock, fetchReviewsMock, checkRateLimitMock, flagRejectedTokenMock, listMock } =
  vi.hoisted(() => ({
    getWorkspaceContextMock: vi.fn(),
    findFirstMock: vi.fn(),
    fetchAllReviewsMock: vi.fn(),
    fetchReviewsMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
    flagRejectedTokenMock: vi.fn(),
    listMock: vi.fn(),
  }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));
vi.mock("@/app/api/connections/google_business_profile/gbpLocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/connections/google_business_profile/gbpLocations")>()),
  listGbpLocationsWithToken: listMock,
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findFirst: findFirstMock } } }));
vi.mock("@/server/googleReviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/googleReviews")>()),
  fetchAllReviews: fetchAllReviewsMock,
  fetchReviews: fetchReviewsMock,
  refreshAccessToken: vi.fn(),
}));

import { GOOGLE_REFUSED_MESSAGE } from "@/server/googleReviews";

import { GET } from "./route";

const get = (query = "") => GET(new Request(`http://localhost/api/reviews/waiting${query}`));

const OWNER = { user: { id: "u1" }, workspace: { id: "ws-1" }, role: "owner" };
const MEMBER = { ...OWNER, role: "member" };

const loc = (n: number) => `accounts/1/locations/${n}`;
const listed = (n: number) => ({ resourceName: loc(n), title: `Shop ${n}`, storeCode: null, address: null, accountName: "A" });
const listing = (count: number) => ({
  ok: true,
  locations: Array.from({ length: count }, (_, i) => listed(i + 1)),
  complete: true,
  unread: { access: false, failed: false },
  refusedOnly: false,
  skippedFailure: null,
});
const connection = (metadata: Record<string, unknown>) => ({
  id: "c1",
  accessToken: "tok",
  refreshToken: "ref",
  expiresAt: null,
  metadata,
});
/** `waiting` unanswered reviews and one answered one. */
const reviews = (waiting: number) => [
  ...Array.from({ length: waiting }, (_, i) => ({ reviewId: `w${i}` })),
  { reviewId: "done", reviewReply: { comment: "Thanks", updateTime: "x" } },
];
/** Each location's waiting count is its number, so the answer shows which were read. */
const byLocation = async (_token: string, name: string) => reviews(Number(name.split("/").pop()));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  getWorkspaceContextMock.mockResolvedValue(OWNER);
  findFirstMock.mockResolvedValue(connection({ locationName: loc(1), locationTitle: "Shop 1" }));
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  flagRejectedTokenMock.mockResolvedValue("flagged");
  listMock.mockResolvedValue(listing(4));
  fetchReviewsMock.mockImplementation(byLocation);
});

describe("GET /api/reviews/waiting", () => {
  // R73-T item 10: Google lists a location with no title; the card reads plain words.
  it("a location Google lists without a title reads \"Unnamed location\"", async () => {
    findFirstMock.mockResolvedValue(connection({ locationName: loc(1), watchedLocations: [loc(2)] }));
    listMock.mockResolvedValue({ ...listing(2), locations: [listed(1), { ...listed(2), title: "" }] });

    const response = await get("?workspaceId=ws-1");

    expect(response.status).toBe(200);
    expect((await response.json()).locations).toEqual([{ locationName: loc(2), title: "Unnamed location", waiting: 2 }]);
  });

  it("an owner gets the counts of the 3 watched locations, in listing order", async () => {
    findFirstMock.mockResolvedValue(connection({ locationName: loc(1), watchedLocations: [loc(4), loc(2), loc(3)] }));

    const response = await get("?workspaceId=ws-1");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      total: 9,
      locations: [
        { locationName: loc(2), title: "Shop 2", waiting: 2 },
        { locationName: loc(3), title: "Shop 3", waiting: 3 },
        { locationName: loc(4), title: "Shop 4", waiting: 4 },
      ],
      omitted: 0,
      failed: 0,
    });
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewsMock.mock.calls.map(([, name]) => name)).toEqual([loc(2), loc(3), loc(4)]);
  });

  // Lead decision (30 Nov): the card counts the newest reviews only; one page of
  // Google's largest (50, newest first) per location, never the following pages.
  it("reads one page of the newest reviews per location, never every page", async () => {
    await get();

    expect(fetchReviewsMock).toHaveBeenCalledTimes(4);
    for (const call of fetchReviewsMock.mock.calls) expect(call).toEqual(["tok", expect.any(String), { newestFirst: true }]);
    expect(fetchAllReviewsMock).not.toHaveBeenCalled();
  });

  it("an owner with no choice saved watches every listed location", async () => {
    const response = await get();

    const body = await response.json();
    expect(body.total).toBe(1 + 2 + 3 + 4);
    expect(body.locations).toHaveLength(4);
  });

  it("a member gets the saved location only, even with watchedLocations set, and no listing is read", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER);
    findFirstMock.mockResolvedValue(
      connection({ locationName: loc(3), locationTitle: "Shop 3", watchedLocations: [loc(1), loc(2), loc(4)] }),
    );

    const response = await get();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      total: 3,
      locations: [{ locationName: loc(3), title: "Shop 3", waiting: 3 }],
      omitted: 0,
      failed: 0,
    });
    expect(listMock).not.toHaveBeenCalled();
    expect(fetchReviewsMock).toHaveBeenCalledTimes(1);
  });

  it("a member with no saved location: nothing counted and nothing asked of Google", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER);
    findFirstMock.mockResolvedValue(connection({ watchedLocations: [loc(1)] }));

    const response = await get();

    await expect(response.json()).resolves.toEqual({ total: 0, locations: [], omitted: 0, failed: 0 });
    expect(fetchReviewsMock).not.toHaveBeenCalled();
  });

  it("12 listed locations: the first 10 are counted and 2 omitted", async () => {
    listMock.mockResolvedValue(listing(12));

    const response = await get();

    const body = await response.json();
    expect(body.omitted).toBe(2);
    expect(body.locations.map((l: { locationName: string }) => l.locationName)).toEqual(
      Array.from({ length: 10 }, (_, i) => loc(i + 1)),
    );
    expect(fetchReviewsMock).toHaveBeenCalledTimes(10);
  });

  // Lead decision (WA fix round 1): over the limit, the saved location is
  // always counted, first, then the rest in listing order.
  it("12 listed with the saved one 11th: it is counted first, and 2 are omitted", async () => {
    listMock.mockResolvedValue(listing(12));
    findFirstMock.mockResolvedValue(connection({ locationName: loc(11) }));

    const body = await (await get()).json();

    expect(body.omitted).toBe(2);
    expect(body.locations.map((l: { locationName: string }) => l.locationName)).toEqual([
      loc(11),
      ...Array.from({ length: 9 }, (_, i) => loc(i + 1)),
    ]);
  });

  it("under the limit, the order stays the listing's with the saved one anywhere", async () => {
    findFirstMock.mockResolvedValue(connection({ locationName: loc(3) }));

    const body = await (await get()).json();

    expect(body.locations.map((l: { locationName: string }) => l.locationName)).toEqual([loc(1), loc(2), loc(3), loc(4)]);
    expect(body.omitted).toBe(0);
  });

  it("one location failing leaves it out with a flag; the others are counted", async () => {
    fetchReviewsMock.mockImplementation(async (token: string, name: string) => {
      if (name === loc(2)) throw Object.assign(new Error("Failed (status 503)"), { status: 503 });
      return byLocation(token, name);
    });

    const response = await get();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      total: 1 + 3 + 4,
      locations: [
        { locationName: loc(1), title: "Shop 1", waiting: 1 },
        { locationName: loc(3), title: "Shop 3", waiting: 3 },
        { locationName: loc(4), title: "Shop 4", waiting: 4 },
      ],
      omitted: 0,
      failed: 1,
    });
  });

  it("a token Google rejects at one location fails the answer and flags the row", async () => {
    fetchReviewsMock.mockImplementation(async (token: string, name: string) => {
      if (name === loc(2)) throw Object.assign(new Error("Failed (status 401)"), { status: 401 });
      return byLocation(token, name);
    });

    const response = await get();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true });
    expect(flagRejectedTokenMock).toHaveBeenCalledTimes(1);
  });

  it("the listing failing fails the answer", async () => {
    listMock.mockResolvedValue({ ok: false, kind: "tryLater", failure: new Error("x") });

    const response = await get();

    expect(response.status).toBe(500);
    expect(fetchReviewsMock).not.toHaveBeenCalled();
  });

  it("signed out: 401", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    const response = await get();

    expect(response.status).toBe(401);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("another workspace's id is refused before anything is read", async () => {
    const response = await get("?workspaceId=ws-other");

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("over the rate limit: 429 and Google is not asked", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 12 });

    const response = await get();

    expect(response.status).toBe(429);
    expect(listMock).not.toHaveBeenCalled();
    expect(fetchReviewsMock).not.toHaveBeenCalled();
  });

  it("a connection flagged for reconnect: the reconnect body, and Google is not asked", async () => {
    findFirstMock.mockResolvedValue({ ...connection({ locationName: loc(1) }), needsReconnect: true });

    const response = await get();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true });
    expect(listMock).not.toHaveBeenCalled();
    expect(fetchReviewsMock).not.toHaveBeenCalled();
  });

  it("no connection: 404 with the owner's step", async () => {
    findFirstMock.mockResolvedValue(null);

    const response = await get();

    expect(response.status).toBe(404);
  });
});
